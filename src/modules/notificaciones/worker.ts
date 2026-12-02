import { randomUUID } from 'node:crypto';
import { env } from '../../config/env';
import { webPush } from '../../config/push';
import { prisma } from '../../db';
import {
  CanalNotificacion,
  EstadoAsignacionAuditoria,
  EstadoEntregaNotificacion,
  RolUsuario,
  TipoNotificacion,
} from '../../generated/prisma/enums';
import {
  evaluarVentanaRecordatorioPeriodo,
  mesAnteriorDe,
  obtenerFechaHoraCDMX,
  obtenerUltimoDiaHabilPeriodo,
  tieneEnvioResultadoValido,
} from '../../utils/periodos';
import { calcularProximoIntento } from './helper';
import { generarQrBuffer } from './qr';
import { obtenerAdjuntoLogoCuadra } from './logo';
import { resolverTemplate } from './templates';
import { generarPdfResultadosGeneral } from './reportes/pdf-resultados';
import { obtenerResultadosGeneral } from '../resultados/servicio';
import { obtenerEstadoControlOperativo } from './control-operativo';
import type { EmailAttachment } from './proveedores/email';
import { enviarCorreo } from './proveedores/email';
import { enviarWhatsapp } from './proveedores/whatsapp';

const workerId = `worker-${process.pid}-${randomUUID()}`;
const MAX_INTENTOS = 5;

type DatosGeneralResultados = {
  resultadoGeneral?: number | null;
  areas?: Array<{
    area: { id: number; nombre: string };
    resultadoMensual?: number | null;
  }>;
};

/**
 * Sincroniza en memoria el snapshot de `Notificacion.datos` con los resultados
 * frescos consultados para el PDF, garantizando consistencia entre HTML y PDF
 * al momento del despacho. Si no hay `datosGeneral`, conserva el snapshot original.
 */
export const sincronizarDatosResultadoMensual = (
  datosOriginales: unknown,
  datosGeneral: DatosGeneralResultados | null | undefined,
): unknown => {
  if (!datosGeneral || typeof datosOriginales !== 'object' || datosOriginales === null) {
    return datosOriginales;
  }

  const payload = datosOriginales as Record<string, unknown>;
  const areasFrescasPorNombre = new Map<string, number | null>();
  for (const item of datosGeneral.areas ?? []) {
    if (item.area?.nombre) {
      areasFrescasPorNombre.set(item.area.nombre, item.resultadoMensual ?? null);
    }
  }

  const areasActualizadas = Array.isArray(payload.areas)
    ? payload.areas.map((areaItem) => {
        if (typeof areaItem !== 'object' || areaItem === null) return areaItem;
        const areaObj = areaItem as { nombre?: unknown; resultado?: unknown };
        if (typeof areaObj.nombre === 'string' && areasFrescasPorNombre.has(areaObj.nombre)) {
          return {
            ...areaObj,
            resultado: areasFrescasPorNombre.get(areaObj.nombre) ?? null,
          };
        }
        return areaItem;
      })
    : payload.areas;

  return {
    ...payload,
    areas: areasActualizadas,
    resultadoGeneral: datosGeneral.resultadoGeneral ?? null,
  };
};

export const procesarEntregasPendientes = async () => {
  const ahora = new Date();

  // Filtrar canales activos según configuración y control operativo.
  // Si EMAIL_ENABLED=false o el control operativo está en PAUSADO (fail-safe),
  // las entregas por canal CORREO permanecen en PENDIENTE sin ser reclamadas ni fallar.
  const infoControl = await obtenerEstadoControlOperativo();
  const canalesPermitidos: CanalNotificacion[] = [CanalNotificacion.PUSH, CanalNotificacion.WHATSAPP];
  if (infoControl.estado === 'ACTIVO' && (env.EMAIL_ENABLED || env.EMAIL_TEST_ENABLED)) {
    canalesPermitidos.push(CanalNotificacion.CORREO);
  }

  const candidatos = await prisma.entregaNotificacion.findMany({
    where: {
      canal: { in: canalesPermitidos },
      OR: [
        { estado: EstadoEntregaNotificacion.PENDIENTE, programadoEn: { lte: ahora }, intentos: { lt: MAX_INTENTOS } },
        { estado: EstadoEntregaNotificacion.FALLIDA, proximoIntentoEn: { lte: ahora, not: null }, intentos: { lt: MAX_INTENTOS } },
        { estado: EstadoEntregaNotificacion.PROCESANDO, bloqueadoHasta: { lt: ahora } },
      ],
    },
    take: 25,
    orderBy: { programadoEn: 'asc' },
  });

  let procesadas = 0;
  for (const candidato of candidatos) {
    const reclamado = await prisma.entregaNotificacion.updateMany({
      where: {
        id: candidato.id,
        canal: { in: canalesPermitidos },
        OR: [
          { estado: EstadoEntregaNotificacion.PENDIENTE, intentos: { lt: MAX_INTENTOS } },
          { estado: EstadoEntregaNotificacion.FALLIDA, proximoIntentoEn: { lte: ahora, not: null }, intentos: { lt: MAX_INTENTOS } },
          { estado: EstadoEntregaNotificacion.PROCESANDO, bloqueadoHasta: { lt: ahora } },
        ],
      },
      data: {
        estado: EstadoEntregaNotificacion.PROCESANDO,
        bloqueadoHasta: new Date(Date.now() + 2 * 60 * 1000),
        bloqueadoPor: workerId,
      },
    });
    if (reclamado.count !== 1) continue;

    await procesarEntrega(candidato.id);
    procesadas++;
  }

  return { procesadas, totalCandidatos: candidatos.length };
};

const procesarEntrega = async (id: number) => {
  const entrega = await prisma.entregaNotificacion.findUniqueOrThrow({
    where: { id },
    include: { notificacion: true, suscripcionPush: true },
  });

  try {
    let idMensajeExterno: string | null = null;
    if (entrega.canal === CanalNotificacion.PUSH) {
      if (!env.VAPID_ENABLED || !entrega.suscripcionPush) throw new Error('Push no configurado');
      await webPush.sendNotification(
        {
          endpoint: entrega.suscripcionPush.endpoint,
          keys: { p256dh: entrega.suscripcionPush.p256dh, auth: entrega.suscripcionPush.auth },
        },
        JSON.stringify({
          titulo: entrega.notificacion.titulo,
          mensaje: entrega.notificacion.mensaje,
          ruta: entrega.notificacion.ruta,
        })
      );
    } else if (entrega.canal === CanalNotificacion.CORREO) {
      // Revalidación inmediata de control operativo: si el sistema fue pausado
      // o el envío de correo no está habilitado mientras la entrega estaba reclamada, liberarla a PENDIENTE.
      const infoControl = await obtenerEstadoControlOperativo();
      const datosPayload = (entrega.notificacion.datos || {}) as Record<string, unknown>;
      const esCanario = Boolean(datosPayload.esCanario || entrega.notificacion.claveDedupe?.startsWith('canary:'));
      const correoHabilitado = env.EMAIL_ENABLED || (env.EMAIL_TEST_ENABLED && esCanario);

      if (!correoHabilitado || infoControl.estado !== 'ACTIVO') {
        await prisma.entregaNotificacion.update({
          where: { id },
          data: {
            estado: EstadoEntregaNotificacion.PENDIENTE,
            bloqueadoHasta: null,
            bloqueadoPor: null,
          },
        });
        return;
      }

      if (!entrega.destinoSnapshot || entrega.destinoSnapshot === 'sin-correo') {
        const err = new Error('Destino de correo no informado');
        (err as unknown as { permanente: boolean }).permanente = true;
        throw err;
      }

      // Revalidación previa al envío para RECORDATORIO de periodo:
      // 1. Si la fecha límite del recordatorio ya expiró (ej. pausa prolongada), cancelar ordenadamente.
      // 2. Si el auditor ya terminó sus auditorías pendientes, cancelar ordenadamente sin enviar.
      if (
        entrega.notificacion.tipo === TipoNotificacion.RECORDATORIO &&
        datosPayload.templateName === 'period_reminder'
      ) {
        const periodo = Number(datosPayload.periodo);
        const mesStr = String(datosPayload.mes || '');
        const [anioStr, numMesStr] = mesStr.split('-');
        const anio = Number(anioStr);
        const mes = Number(numMesStr);

        if (anio && mes && (periodo === 1 || periodo === 2)) {
          // Revalidar si la ventana ya es obsoleta
          const diasInhabiles = await prisma.diaInhabil.findMany({ select: { fecha: true } });
          const diasInhabilesSet = new Set(diasInhabiles.map((d) => {
            const f = new Date(d.fecha);
            return `${f.getUTCFullYear()}-${String(f.getUTCMonth() + 1).padStart(2, '0')}-${String(f.getUTCDate()).padStart(2, '0')}`;
          }));
          const fechaRecordatorio = obtenerUltimoDiaHabilPeriodo(anio, mes, periodo as 1 | 2, diasInhabilesSet);
          const ventana = evaluarVentanaRecordatorioPeriodo(fechaRecordatorio, new Date());
          if (ventana.esObsoleto) {
            await prisma.entregaNotificacion.update({
              where: { id },
              data: {
                estado: EstadoEntregaNotificacion.CANCELADA,
                proximoIntentoEn: null,
                ultimoError: `Recordatorio vencido (${ventana.motivo}). Envío cancelado por fecha expirada.`,
                bloqueadoHasta: null,
                bloqueadoPor: null,
              },
            });
            return;
          }

          const asignaciones = await prisma.asignacionAuditoria.findMany({
            where: {
              auditorId: entrega.notificacion.usuarioId,
              estado: {
                in: [EstadoAsignacionAuditoria.PENDIENTE, EstadoAsignacionAuditoria.EN_PROCESO],
              },
              completadoEn: null,
              objetivoAuditoria: {
                anio,
                mes,
                periodo,
                canceladoEn: null,
              },
            },
            include: {
              objetivoAuditoria: {
                include: { envioResultado: true, enviosAuditoria: true },
              },
            },
          });

          const pendientesReales = asignaciones.filter(
            (asig) => !tieneEnvioResultadoValido(asig.objetivoAuditoria)
          );

          if (pendientesReales.length === 0) {
            // El auditor ya concluyó sus auditorías; no enviar aviso extemporáneo ni marcar FALLIDA
            await prisma.entregaNotificacion.update({
              where: { id },
              data: {
                estado: EstadoEntregaNotificacion.CANCELADA,
                proximoIntentoEn: null,
                ultimoError: 'Auditorías ya completadas previamente. Envío de recordatorio omitido.',
                bloqueadoHasta: null,
                bloqueadoPor: null,
              },
            });
            return;
          }
        }
      }

      // Revalidación previa al envío para ASIGNACION_MENSUAL_CORREO:
      // Si el mes asignado ya concluyó (ej. pausa prolongada), cancelar ordenadamente para no enviar correos del pasado.
      if (
        entrega.notificacion.tipo === TipoNotificacion.ASIGNACION_MENSUAL_CORREO ||
        datosPayload.templateName === 'audit_assignment_monthly'
      ) {
        const mesStr = String(datosPayload.mes || '');
        const cdmx = obtenerFechaHoraCDMX(new Date());
        const mesActualYMD = cdmx.yyyyMMdd.slice(0, 7); // "YYYY-MM"
        if (mesStr && mesStr < mesActualYMD) {
          await prisma.entregaNotificacion.update({
            where: { id },
            data: {
              estado: EstadoEntregaNotificacion.CANCELADA,
              proximoIntentoEn: null,
              ultimoError: `Asignación mensual caducada (mes asignado: ${mesStr}, mes en curso: ${mesActualYMD}). Envío omitido por periodo vencido.`,
              bloqueadoHasta: null,
              bloqueadoPor: null,
            },
          });
          return;
        }
      }

      // Revalidación previa al envío para RESULTADO_MENSUAL_CORREO:
      // Los resultados mensuales corresponden al mes inmediatamente anterior.
      // Si el mes reportado es anterior al mes inmediatamente anterior (ej. pausa prolongada de más de 1 mes),
      // cancelar ordenadamente para no enviar reportes de meses ya lejanos.
      if (
        entrega.notificacion.tipo === TipoNotificacion.RESULTADO_MENSUAL_CORREO ||
        datosPayload.templateName === 'monthly_results'
      ) {
        const mesStr = String(datosPayload.mes || '');
        const cdmx = obtenerFechaHoraCDMX(new Date());
        const [anioActual, mesActualNum] = cdmx.yyyyMMdd.split('-').map(Number);
        const mesAnteriorObj = mesAnteriorDe(anioActual, mesActualNum);
        const mesInmediatamenteAnterior = `${mesAnteriorObj.anio}-${String(mesAnteriorObj.mes).padStart(2, '0')}`;

        if (mesStr && mesStr < mesInmediatamenteAnterior) {
          await prisma.entregaNotificacion.update({
            where: { id },
            data: {
              estado: EstadoEntregaNotificacion.CANCELADA,
              proximoIntentoEn: null,
              ultimoError: `Resultado mensual caducado (mes reportado: ${mesStr}, mes anterior oficial: ${mesInmediatamenteAnterior}). Envío omitido por antigüedad.`,
              bloqueadoHasta: null,
              bloqueadoPor: null,
            },
          });
          return;
        }
      }

      const esResultadoMensual =
        entrega.notificacion.tipo === TipoNotificacion.RESULTADO_MENSUAL_CORREO ||
        datosPayload.templateName === 'monthly_results';

      // Consultar resultados frescos una sola vez para sincronizar HTML y PDF.
      // Si falla la consulta, se conserva el snapshot original como respaldo.
      let datosGeneralResultados: Awaited<ReturnType<typeof obtenerResultadosGeneral>> | null = null;
      if (esResultadoMensual) {
        try {
          const mesYMD = String(datosPayload.mes || '');
          if (mesYMD) {
            const authInterna = { usuarioId: 0, rol: RolUsuario.SUPER_ADMIN };
            datosGeneralResultados = await obtenerResultadosGeneral(prisma, authInterna, {
              tipo: 'mes',
              mes: mesYMD,
            });
          }
        } catch {
          // Respaldo: continuar con snapshot original de entrega.notificacion.datos
        }
      }

      const datosParaTemplate = esResultadoMensual
        ? sincronizarDatosResultadoMensual(entrega.notificacion.datos, datosGeneralResultados)
        : entrega.notificacion.datos;

      const templateResult = resolverTemplate(datosParaTemplate, {
        titulo: entrega.notificacion.titulo,
        mensaje: entrega.notificacion.mensaje,
        ruta: entrega.notificacion.ruta,
      });

      const attachments: EmailAttachment[] = [];
      const logoAttachment = obtenerAdjuntoLogoCuadra();
      if (logoAttachment) {
        attachments.push(logoAttachment);
      }

      if (templateResult?.qrUrl) {
        try {
          const qrBuffer = await generarQrBuffer(templateResult.qrUrl);
          attachments.push({
            filename: 'qr-code.png',
            content: qrBuffer,
            cid: 'qr-code',
            contentType: 'image/png',
            contentDisposition: 'inline',
          });
        } catch {
          // Si falla la generación del QR, continuar con el correo sin bloquear
        }
      }

      // Adjuntar PDF de Resultados Generales reutilizando los mismos resultados frescos del HTML
      if (esResultadoMensual && datosGeneralResultados) {
        try {
          const mesYMD = String(datosPayload.mes || '');
          const mesEtiqueta = String(datosPayload.mesEtiqueta || mesYMD);
          if (mesYMD) {
            const pdfBuffer = await generarPdfResultadosGeneral(datosGeneralResultados, mesEtiqueta);
            attachments.push({
              filename: `Resultados Generales 5S - ${mesYMD}.pdf`,
              content: pdfBuffer,
              contentType: 'application/pdf',
            });
          }
        } catch {
          // Si falla la generación del PDF, continuar con el despacho del correo
        }
      }

      const resEnvio = await enviarCorreo(
        {
          to: entrega.destinoSnapshot,
          subject: (datosPayload.subject as string) ?? templateResult?.subject ?? entrega.notificacion.titulo,
          text: (datosPayload.text as string) ?? templateResult?.text ?? entrega.notificacion.mensaje,
          html: (datosPayload.html as string) ?? templateResult?.html,
          attachments: attachments.length > 0 ? attachments : undefined,
        },
        { esCanario }
      );

      if (!resEnvio.enviado) {
        const error = new Error(resEnvio.error ?? 'Fallo al enviar correo');
        (error as unknown as { permanente?: boolean; retryAfterSeconds?: number }).permanente = resEnvio.permanente;
        (error as unknown as { permanente?: boolean; retryAfterSeconds?: number }).retryAfterSeconds = resEnvio.retryAfterSeconds;
        throw error;
      }

      idMensajeExterno = resEnvio.idMensajeExterno ?? null;
    } else if (entrega.canal === CanalNotificacion.WHATSAPP) {
      if (!entrega.destinoSnapshot) throw new Error('Destino WhatsApp no informado');
      const resultado = await enviarWhatsapp(entrega.destinoSnapshot, entrega.notificacion.mensaje);
      if (!resultado.enviado) throw new Error(resultado.error);
    }

    await prisma.entregaNotificacion.update({
        where: { id },
        data: {
          estado: EstadoEntregaNotificacion.ENVIADA,
          enviadoEn: new Date(),
          ultimoIntentoEn: new Date(),
          bloqueadoHasta: null,
          bloqueadoPor: null,
          ultimoError: null,
          ...(idMensajeExterno ? { idMensajeExterno } : {}),
        },
      });
  } catch (error) {
    const errObj = error as { permanente?: boolean; message?: string; retryAfterSeconds?: number };
    const esPermanente = errObj?.permanente === true;
    const nuevosIntentos = Math.min(MAX_INTENTOS, entrega.intentos + 1);
    const maxAlcanzado = nuevosIntentos >= MAX_INTENTOS;

    let proximoIntentoEn: Date | null = null;
    if (!esPermanente && !maxAlcanzado) {
      if (typeof errObj?.retryAfterSeconds === 'number' && errObj.retryAfterSeconds > 0) {
        proximoIntentoEn = new Date(Date.now() + errObj.retryAfterSeconds * 1000);
      } else {
        proximoIntentoEn = calcularProximoIntento(nuevosIntentos);
      }
    }

    await prisma.entregaNotificacion.update({
      where: { id },
      data: {
        estado: EstadoEntregaNotificacion.FALLIDA,
        intentos: nuevosIntentos,
        ultimoIntentoEn: new Date(),
        proximoIntentoEn,
        ultimoError: error instanceof Error ? error.message.slice(0, 1000) : 'Error desconocido',
        bloqueadoHasta: null,
        bloqueadoPor: null,
      },
    });
  }
};