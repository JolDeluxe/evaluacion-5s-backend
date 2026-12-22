import fs from 'node:fs';
import path from 'node:path';
import { prisma } from '../src/db';
import {
  CanalNotificacion,
  EstadoAsignacionAuditoria,
  EstadoEntregaNotificacion,
  TipoNotificacion,
} from '../src/generated/prisma/enums';
import {
  renderPeriodReminder,
  type PeriodReminderData,
} from '../src/modules/notificaciones/templates/period_reminder';
import { appUrl, sanearUrlPublica } from '../src/utils/app-urls';
import { hashSha256, normalizarCorreo } from '../src/utils/crypto';
import { tieneEnvioResultadoValido } from '../src/utils/periodos';

/**
 * Script extraordinario de UNA SOLA OCASIÓN.
 * Envía el recordatorio de auditorías P2 de diciembre 2026 hoy (22 de diciembre)
 * con aclaración por periodo vacacional, SIN modificar `dias_inhabiles`, `terminaEn`,
 * el cron habitual ni las claves de deduplicación del recordatorio normal.
 *
 * Uso:
 *   bun scripts/enviar-recordatorio-vacaciones-2026-12-p2.ts             (dry-run por defecto)
 *   bun scripts/enviar-recordatorio-vacaciones-2026-12-p2.ts --dry-run
 *   bun scripts/enviar-recordatorio-vacaciones-2026-12-p2.ts --confirmar
 */

const ANIO = 2026;
const MES = 12;
const PERIODO = 2 as const;
const YYYY_MM = '2026-12';
const MES_ETIQUETA = 'Diciembre 2026';
const FECHA_RECOMENDADA = '22 de diciembre de 2026';
const FECHA_LIMITE_OFICIAL = '31 de Diciembre de 2026';
const PREFIJO_DEDUPE = 'recordatorio-periodo-vacaciones-correo';

const args = new Set(process.argv.slice(2));
const modoConfirmar = args.has('--confirmar');
const modoDryRun = !modoConfirmar || args.has('--dry-run');

const esErrorP2002 = (error: unknown): boolean => (
  typeof error === 'object'
  && error !== null
  && 'code' in error
  && (error as { code?: unknown }).code === 'P2002'
);

const escapeHtml = (text?: string | null): string => {
  if (!text) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
};

/**
 * Construye el HTML y texto plano manteniendo intacta la estructura institucional
 * de `renderPeriodReminder` (logo, tabla de áreas, botón CTA, QR y footer) y
 * reutilizando su `subject` y `qrUrl` canónicos, sin reemplazos frágiles de cadenas.
 */
const renderRecordatorioVacaciones = (data: PeriodReminderData) => {
  const base = renderPeriodReminder(data);
  const nombreSeguro = escapeHtml(data.auditorNombre);
  const mesSeguro = escapeHtml(data.mesEtiqueta);

  const filasAreasHtml = data.areas
    .map(
      (area, index) => `
        <tr style="border-top: 1px solid #f4f4f5;">
          <td style="padding: 11px 16px; font-size: 13px; font-weight: 600; color: #71717a; width: 40px; text-align: center; border-right: 1px solid #f4f4f5;">${index + 1}</td>
          <td style="padding: 11px 16px; font-size: 13px; font-weight: 700; color: #18181b; text-transform: uppercase; letter-spacing: 0.02em;">${escapeHtml(area)}</td>
        </tr>
      `,
    )
    .join('');

  const html = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(base.subject)}</title>
</head>
<body style="margin: 0; padding: 0; background-color: #f4f4f5; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; -webkit-font-smoothing: antialiased; color: #18181b;">
  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color: #f4f4f5; padding: 32px 16px;">
    <tr>
      <td align="center">
        <table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width: 580px; background-color: #ffffff; border: 1px solid #e4e4e7; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 12px rgba(0, 0, 0, 0.04);">
          <!-- Header Institucional Cuadra -->
          <tr>
            <td align="center" style="background-color: #ffffff; padding: 28px 24px 20px 24px; border-bottom: 1px solid #e4e4e7;">
              <img src="cid:logo-cuadra" alt="Cuadra" width="160" style="display: block; margin: 0 auto; border: 0; outline: none; text-decoration: none; width: 160px; max-width: 100%; height: auto;" />
              <div style="margin-top: 14px; font-size: 11px; font-weight: 800; color: #71717a; text-transform: uppercase; letter-spacing: 0.15em;">
                Sistema de Encuestas 5S
              </div>
            </td>
          </tr>

          <!-- Body -->
          <tr>
            <td style="padding: 32px 32px 28px 32px; background-color: #ffffff;">
              <div style="display: inline-block; background-color: #fef2f2; border: 1px solid #fecaca; border-radius: 6px; padding: 4px 10px; margin-bottom: 16px;">
                <span style="font-size: 11px; font-weight: 800; color: #b91c1c; text-transform: uppercase; letter-spacing: 0.08em;">
                  Aviso Especial — Periodo Vacacional
                </span>
              </div>

              <h1 style="margin: 0 0 20px 0; font-size: 20px; font-weight: 800; color: #18181b; letter-spacing: -0.02em; line-height: 1.3;">
                Recordatorio: Periodo ${data.periodo} por Concluir
              </h1>

              <p style="margin: 0 0 16px 0; font-size: 15px; color: #27272a; line-height: 1.6;">
                Hola <strong>${nombreSeguro}</strong>,
              </p>

              <p style="margin: 0 0 14px 0; font-size: 14px; color: #52525b; line-height: 1.6;">
                Con motivo de las vacaciones de fin de año, te recomendamos completar tus evaluaciones pendientes del <strong>Periodo ${data.periodo} (${mesSeguro})</strong> hoy, <strong>${FECHA_RECOMENDADA}</strong>, ya que será el último día de actividades para la mayoría del personal.
              </p>

              <p style="margin: 0 0 20px 0; font-size: 14px; color: #27272a; line-height: 1.6; background-color: #fafafa; border-left: 3px solid #18181b; padding: 12px 14px; border-radius: 0 6px 6px 0;">
                <strong>La fecha límite oficial para completar las auditorías continúa siendo el 31 de diciembre de 2026.</strong> En caso de continuar laborando en la empresa durante esos días, podrán realizarlas hasta dicha fecha.
              </p>

              <p style="margin: 0 0 16px 0; font-size: 13px; font-weight: 700; color: #3f3f46; text-transform: uppercase; letter-spacing: 0.05em;">
                Áreas pendientes de evaluar:
              </p>

              <!-- Tabla de Áreas Pendientes -->
              <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin: 0 0 28px 0; border: 1px solid #e4e4e7; border-radius: 8px; border-collapse: separate; overflow: hidden; background-color: #ffffff;">
                <thead>
                  <tr style="background-color: #fafafa;">
                    <th style="padding: 10px 16px; font-size: 11px; font-weight: 700; color: #71717a; text-transform: uppercase; letter-spacing: 0.08em; width: 40px; text-align: center; border-bottom: 1px solid #e4e4e7;">#</th>
                    <th style="padding: 10px 16px; font-size: 11px; font-weight: 700; color: #71717a; text-transform: uppercase; letter-spacing: 0.08em; text-align: left; border-bottom: 1px solid #e4e4e7;">Área / Departamento Pendiente</th>
                  </tr>
                </thead>
                <tbody>
                  ${filasAreasHtml}
                </tbody>
              </table>

              <!-- Botón CTA -->
              <div style="text-align: center; margin: 32px 0 28px 0;">
                <a href="${data.urlMisAuditorias}" style="display: inline-block; background-color: #18181b; color: #ffffff; padding: 13px 32px; font-size: 14px; font-weight: 700; text-decoration: none; border-radius: 6px; box-shadow: 0 2px 4px rgba(0,0,0,0.08);">
                  Completar Auditorías &rarr;
                </a>
              </div>

              <!-- Sección QR -->
              <div style="margin-top: 32px; padding-top: 24px; border-top: 1px solid #e4e4e7; text-align: center;">
                <p style="margin: 0 0 14px 0; font-size: 12px; font-weight: 700; color: #52525b; text-transform: uppercase; letter-spacing: 0.06em;">
                  O escanea el código QR desde tu dispositivo móvil
                </p>
                <div style="display: inline-block; padding: 10px; background-color: #ffffff; border: 1px solid #e4e4e7; border-radius: 8px; box-shadow: 0 1px 3px rgba(0,0,0,0.04);">
                  <img src="cid:qr-code" alt="Código QR para acceso a auditorías" width="150" height="150" style="display: block; margin: 0 auto; border: 0; width: 150px; height: 150px;" />
                </div>
              </div>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color: #fafafa; padding: 20px 32px; border-top: 1px solid #e4e4e7; text-align: center;">
              <p style="margin: 0; font-size: 12px; color: #71717a; line-height: 1.5;">
                Este es un aviso automático generado por el Sistema de Encuestas 5S de Cuadra.
              </p>
              <p style="margin: 4px 0 0 0; font-size: 12px; color: #a1a1aa;">
                Por favor no respondas a este correo.
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const areasTexto = data.areas.map((a, i) => `  ${i + 1}. ${a}`).join('\n');
  const text = `CUADRA — SISTEMA DE ENCUESTAS 5S
AVISO ESPECIAL — PERIODO VACACIONAL (PERIODO ${data.periodo} — ${data.mesEtiqueta})
============================================================

Hola ${data.auditorNombre},

Con motivo de las vacaciones de fin de año, te recomendamos completar tus evaluaciones pendientes del Periodo ${data.periodo} (${data.mesEtiqueta}) hoy, ${FECHA_RECOMENDADA}, ya que será el último día de actividades para la mayoría del personal.

La fecha límite oficial para completar las auditorías continúa siendo el 31 de diciembre de 2026. En caso de continuar laborando en la empresa durante esos días, podrán realizarlas hasta dicha fecha.

Áreas pendientes de evaluar:
${areasTexto}

Para ingresar al sistema y completar tus auditorías:
${data.urlMisAuditorias}

------------------------------------------------------------
Este es un aviso automático generado por el Sistema de Encuestas 5S de Cuadra.
Por favor no respondas a este correo.
`;

  return {
    subject: base.subject,
    html,
    text,
    qrUrl: base.qrUrl,
  };
};

async function main() {
  const ahora = new Date();
  console.log('============================================================');
  console.log('RECORDATORIO EXTRAORDINARIO P2 — DICIEMBRE 2026 (VACACIONES)');
  console.log(`Modo: ${modoConfirmar ? 'CONFIRMAR (escribirá en BD y encolará correos)' : 'DRY-RUN (solo lectura, NO enviará correos)'}`);
  console.log(`Fecha actual servidor: ${ahora.toISOString()}`);
  console.log('============================================================\n');

  // 1. Misma consulta y filtrado que `reconciliarRecordatoriosPeriodo`
  const asignaciones = await prisma.asignacionAuditoria.findMany({
    where: {
      estado: {
        in: [EstadoAsignacionAuditoria.PENDIENTE, EstadoAsignacionAuditoria.EN_PROCESO],
      },
      completadoEn: null,
      objetivoAuditoria: {
        anio: ANIO,
        mes: MES,
        periodo: PERIODO,
        canceladoEn: null,
      },
    },
    include: {
      auditor: {
        select: { id: true, nombre: true, correo: true, activo: true },
      },
      objetivoAuditoria: {
        include: {
          envioResultado: true,
          enviosAuditoria: true,
          area: { select: { id: true, nombre: true } },
        },
      },
    },
  });

  // 2. Consolidar 1 entrada por auditor con sus áreas pendientes reales
  const porAuditor = new Map<
    number,
    {
      auditor: { id: number; nombre: string; correo: string | null; activo: boolean };
      areas: string[];
    }
  >();

  for (const asig of asignaciones) {
    if (!asig.auditor.activo) continue;
    if (tieneEnvioResultadoValido(asig.objetivoAuditoria)) continue;

    const auditorId = asig.auditor.id;
    const actual = porAuditor.get(auditorId) ?? {
      auditor: asig.auditor,
      areas: [],
    };

    const nombreArea = asig.objetivoAuditoria.area?.nombre || asig.objetivoAuditoria.nombreAreaSnapshot;
    if (nombreArea && !actual.areas.includes(nombreArea)) {
      actual.areas.push(nombreArea);
    }

    porAuditor.set(auditorId, actual);
  }

  if (porAuditor.size === 0) {
    console.log('No se encontraron auditores con auditorías P2 de diciembre 2026 pendientes.');
    return;
  }

  const urlMisAuditorias = sanearUrlPublica(appUrl('/mis-auditorias'));
  let creadas = 0;
  let duplicadas = 0;
  let sinCorreo = 0;
  let previewGuardada = false;

  for (const [auditorId, { auditor, areas }] of porAuditor.entries()) {
    if (areas.length === 0) continue;

    const areasOrdenadas = [...areas].sort((a, b) => a.localeCompare(b, 'es'));
    const claveDedupe = `${PREFIJO_DEDUPE}:${auditorId}:${YYYY_MM}:P${PERIODO}`;
    const correoNormalizado = normalizarCorreo(auditor.correo);

    const existente = await prisma.notificacion.findUnique({
      where: { claveDedupe },
      include: {
        entregasNotificacion: {
          where: { canal: CanalNotificacion.CORREO },
          select: { id: true, estado: true, enviadoEn: true },
        },
      },
    });

    const templateData: PeriodReminderData = {
      templateName: 'period_reminder',
      templateVersion: 'v1',
      auditorNombre: auditor.nombre,
      periodo: PERIODO,
      mes: YYYY_MM,
      mesEtiqueta: MES_ETIQUETA,
      fechaLimite: FECHA_LIMITE_OFICIAL,
      areas: areasOrdenadas,
      urlMisAuditorias,
    };

    const renderizado = renderRecordatorioVacaciones(templateData);

    // Guardar una sola vista previa HTML en modo dry-run para inspección visual
    if (modoDryRun && !previewGuardada) {
      const tmpDir = path.resolve(process.cwd(), 'tmp');
      fs.mkdirSync(tmpDir, { recursive: true });
      const previewPath = path.join(tmpDir, 'preview-recordatorio-vacaciones-2026-12-p2.html');
      fs.writeFileSync(previewPath, renderizado.html, 'utf8');
      console.log(`Vista previa HTML guardada en: ${previewPath}\n`);
      previewGuardada = true;
    }

    if (existente) {
      const estadoEntrega = existente.entregasNotificacion[0]?.estado ?? 'SIN_ENTREGA';
      console.log(`[OMITIDO - DUPLICADO] Auditor #${auditorId} | ${auditor.nombre} | ${correoNormalizado ?? 'sin correo'} | clave=${claveDedupe} (${estadoEntrega})`);
      duplicadas += 1;
      continue;
    }

    if (!correoNormalizado) {
      console.log(`[SIN CORREO]          Auditor #${auditorId} | ${auditor.nombre} | Áreas: ${areasOrdenadas.join(', ')}`);
    } else {
      console.log(`[${modoConfirmar ? 'ENCOLAR' : 'SIMULAR'}]             Auditor #${auditorId} | ${auditor.nombre} <${correoNormalizado}> | Áreas (${areasOrdenadas.length}): ${areasOrdenadas.join(', ')}`);
    }

    if (modoDryRun) {
      if (correoNormalizado) creadas += 1;
      else sinCorreo += 1;
      continue;
    }

    const mensajePlano = `Hola ${auditor.nombre}, con motivo de las vacaciones de fin de año te recomendamos completar hoy (${FECHA_RECOMENDADA}) tus auditorías pendientes del Periodo ${PERIODO} (${MES_ETIQUETA}): ${areasOrdenadas.join(', ')}. La fecha límite oficial continúa siendo el 31 de diciembre de 2026.`;

    const payloadDatos = {
      ...templateData,
      subject: renderizado.subject,
      html: renderizado.html,
      text: renderizado.text,
      esEnvioExtraordinarioVacaciones: true,
    };

    let notificacion;
    try {
      notificacion = await prisma.notificacion.create({
        data: {
          usuarioId: auditorId,
          claveDedupe,
          tipo: TipoNotificacion.RECORDATORIO,
          titulo: renderizado.subject,
          mensaje: mensajePlano,
          ruta: '/mis-auditorias',
          datos: payloadDatos,
        },
      });
    } catch (error) {
      if (esErrorP2002(error)) {
        const colision = await prisma.notificacion.findUnique({ where: { claveDedupe } });
        if (colision) {
          console.log(`  -> Colisión concurrente P2002 confirmada para ${claveDedupe}; omitido.`);
          duplicadas += 1;
          continue;
        }
      }
      throw error;
    }

    if (correoNormalizado) {
      const destinoHash = hashSha256(correoNormalizado);
      await prisma.entregaNotificacion.create({
        data: {
          notificacionId: notificacion.id,
          canal: CanalNotificacion.CORREO,
          estado: EstadoEntregaNotificacion.PENDIENTE,
          destinoSnapshot: correoNormalizado,
          destinoHash,
          programadoEn: ahora,
        },
      });
      creadas += 1;
    } else {
      const dummyHash = hashSha256(`sin-correo:${auditorId}`);
      await prisma.entregaNotificacion.create({
        data: {
          notificacionId: notificacion.id,
          canal: CanalNotificacion.CORREO,
          estado: EstadoEntregaNotificacion.CANCELADA,
          destinoSnapshot: 'sin-correo',
          destinoHash: dummyHash,
          ultimoError: 'El auditor no tiene correo electrónico registrado.',
          programadoEn: ahora,
        },
      });
      sinCorreo += 1;
    }
  }

  console.log('\n------------------------------------------------------------');
  console.log(`Total auditores con pendientes: ${porAuditor.size}`);
  console.log(`${modoConfirmar ? 'Entregas encoladas' : 'A encolar (simulación)'}: ${creadas}`);
  console.log(`Omitidos (duplicados): ${duplicadas}`);
  console.log(`Sin correo: ${sinCorreo}`);
  console.log('------------------------------------------------------------');

  if (modoDryRun) {
    console.log('\n[DRY-RUN] No se realizaron cambios en la base de datos ni se enviaron correos.');
    console.log('Para ejecutar el envío real, vuelve a correr este script con la bandera --confirmar');
  } else {
    console.log('\nEntregas encoladas en PENDIENTE. El worker de PM2 las procesará automáticamente en ~1-2 minutos.');
  }
}

main()
  .catch((error) => {
    console.error('Error al ejecutar el recordatorio extraordinario:', error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
