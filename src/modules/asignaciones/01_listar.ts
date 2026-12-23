import type { Request, Response } from 'express';
import { z } from 'zod';
import type { PrismaTransaction } from '../../db';
import { prisma } from '../../db';
import { Prisma } from '../../generated/prisma/client';
import { EstadoAsignacionAuditoria, OrigenEnvioAuditoria, RolUsuario } from '../../generated/prisma/enums';
import { prohibido } from '../../utils/errores';
import { obtenerPaginacion } from '../../utils/paginacion';
import { puedeAdministrar5S } from '../../utils/permisos';
import { responderLista } from '../../utils/respuesta';
import { calcularCierreConGracia, obtenerPeriodoInmediatamenteAnterior, obtenerAsignacionesBloqueadorasPeriodoAnterior, construirPayloadBloqueoPeriodoAnterior } from '../../utils/periodos';
import { determinarEstadoChip } from '../cumplimientos/servicio_kpi';

const esquemaQuery = z
  .object({
    estado: z.enum(EstadoAsignacionAuditoria).optional(),
    auditorId: z.coerce.number().int().positive().optional(),
    objetivoAuditoriaId: z.coerce.number().int().positive().optional(),
    tipoBandeja: z.enum(['EJECUTABLES', 'HISTORIAL', 'COMODIN']).optional(),
    anio: z.coerce.number().int().optional(),
    mes: z.coerce.number().int().optional(),
  })
  .passthrough();

const mismanoche = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
const mismoDia = (d1: Date, d2: Date) => (
  d1.getFullYear() === d2.getFullYear()
  && d1.getMonth() === d2.getMonth()
  && d1.getDate() === d2.getDate()
);

const mapearResultadoAuditoria = (asig: {
  auditorId: number;
  reabiertaHasta?: Date | string | null;
  objetivoAuditoria: {
    terminaEn: Date | string;
    envioResultadoId?: number | null;
    canceladoEn?: Date | string | null;
    envioResultado?: {
      invalidadoEn?: Date | string | null;
      realizadaATiempo?: boolean | null;
      verificadoEn?: Date | string | null;
      finalizadoEn?: Date | string | null;
      porcentaje?: Prisma.Decimal | number | string | null;
      enviadoPorUsuarioId?: number | null;
      enlaceInvitadoId?: number | null;
      origen?: string | null;
      enviadoPorUsuario?: { nombre?: string | null } | null;
    } | null;
  };
}, ahora = new Date()) => {
  const objetivo = asig.objetivoAuditoria;
  const envio = objetivo.envioResultado;
  const realizada = Boolean(envio && !envio.invalidadoEn);
  const realizadaATiempoCalculada = envio?.verificadoEn
    ? new Date(envio.verificadoEn) <= new Date(objetivo.terminaEn)
    : false;
  const realizadaATiempo = Boolean(envio?.realizadaATiempo ?? realizadaATiempoCalculada);
  const fechaRealizacion = realizada
    ? (envio?.verificadoEn ?? envio?.finalizadoEn ?? null)
    : null;
  const estadoChip = determinarEstadoChip(
    {
      terminaEn: new Date(objetivo.terminaEn),
      envioResultadoId: objetivo.envioResultadoId ?? null,
      canceladoEn: objetivo.canceladoEn ? new Date(objetivo.canceladoEn) : null,
    },
    envio
      ? {
          realizadaATiempo,
          invalidadoEn: envio.invalidadoEn ? new Date(envio.invalidadoEn) : null,
        }
      : null,
    ahora,
    asig.reabiertaHasta ? new Date(asig.reabiertaHasta) : null,
  );

  return {
    realizada,
    realizadaATiempo,
    estadoChip,
    fechaRealizacion,
    porcentaje: realizada && envio?.porcentaje != null ? Number(envio.porcentaje) : null,
    ejecutadoPorApoyo: Boolean(envio?.enviadoPorUsuarioId && envio.enviadoPorUsuarioId !== asig.auditorId),
    nombreEjecutor: envio?.enviadoPorUsuario?.nombre || null,
    esInvitado: Boolean(envio?.enlaceInvitadoId || envio?.origen === OrigenEnvioAuditoria.INVITADO),
  };
};

export const obtenerEjecutablesUsuario = async (
  tx: PrismaTransaction,
  usuarioId: number,
  ahora = new Date(),
) => {
  const rawAsignaciones = await tx.asignacionAuditoria.findMany({
    where: {
      auditorId: usuarioId,
      estado: { not: EstadoAsignacionAuditoria.CANCELADA },
      objetivoAuditoria: {
        iniciaEn: { lte: ahora },
      },
    },
    include: {
      auditor: {
        select: {
          id: true,
          nombre: true,
          nombreUsuario: true,
        },
      },
      objetivoAuditoria: {
        include: {
          area: {
            select: {
              id: true,
              codigo: true,
              nombre: true,
              tipo: true,
            },
          },
          envioResultado: {
            include: {
              enviadoPorUsuario: {
                select: {
                  id: true,
                  nombre: true,
                },
              },
            },
          },
          enviosAuditoria: true,
        },
      },
    },
    orderBy: [
      { venceEn: 'asc' },
      { id: 'asc' },
    ],
  });

  const rawMapped = await Promise.all(
    rawAsignaciones.map(async (asig) => {
      const infoPeriodo = obtenerEstadoEjecucion(asig, ahora);
      const prev = obtenerPeriodoInmediatamenteAnterior(
        asig.objetivoAuditoria.anio,
        asig.objetivoAuditoria.mes,
        asig.objetivoAuditoria.periodo,
      );
      const bloqueadoras = await obtenerAsignacionesBloqueadorasPeriodoAnterior(
        tx,
        usuarioId,
        asig.objetivoAuditoria.anio,
        asig.objetivoAuditoria.mes,
        asig.objetivoAuditoria.periodo,
        ahora,
      );

      const bloqueoPeriodoAnterior = bloqueadoras.length > 0
        ? construirPayloadBloqueoPeriodoAnterior(prev, bloqueadoras, ahora)
        : null;

      const venceEnEfectiva = asig.reabiertaHasta
        ? new Date(asig.reabiertaHasta)
        : new Date(asig.objetivoAuditoria.terminaEn);

      return {
        ...asig,
        ...mapearResultadoAuditoria(asig),
        venceEn: venceEnEfectiva,
        infoPeriodo,
        bloqueoPeriodoAnterior,
      };
    })
  );

  return rawMapped.filter((asig) => {
    if (asig.estado === EstadoAsignacionAuditoria.CANCELADA) return false;
    if (asig.objetivoAuditoria.iniciaEn > ahora) return false;
    return asig.infoPeriodo.realizable && asig.estado !== EstadoAsignacionAuditoria.COMPLETADA;
  });
};

export const obtenerEstadoEjecucion = (
  asig: {
    estado: EstadoAsignacionAuditoria;
    reabiertaHasta?: Date | string | null;
    completadoEn?: Date | string | null;
    objetivoAuditoria: {
      iniciaEn: Date | string;
      terminaEn: Date | string;
      envioResultado?: { verificadoEn?: Date | string | null } | null;
    };
  },
  ahora = new Date(),
) => {
  if (asig.estado === EstadoAsignacionAuditoria.CANCELADA) {
    return { status: 'CANCELADA', texto: 'Cancelada', color: 'gris', realizable: false };
  }

  const iniciaEn = new Date(asig.objetivoAuditoria.iniciaEn);
  const terminaEn = new Date(asig.objetivoAuditoria.terminaEn);
  const cierreGracia = calcularCierreConGracia(terminaEn);
  const reabiertaHasta = asig.reabiertaHasta ? new Date(asig.reabiertaHasta) : null;

  if (ahora < mismanoche(iniciaEn) && !mismoDia(ahora, iniciaEn) && ahora < iniciaEn) {
    return {
      status: 'AUN_NO_INICIA',
      texto: 'Aún no inicia',
      badgeTexto: 'Aún no inicia',
      color: 'gris',
      realizable: false,
    };
  }

  if (asig.estado === EstadoAsignacionAuditoria.COMPLETADA) {
    const completadoEn = asig.completadoEn
      ? new Date(asig.completadoEn)
      : (asig.objetivoAuditoria.envioResultado?.verificadoEn
          ? new Date(asig.objetivoAuditoria.envioResultado.verificadoEn)
          : ahora);
    const aTiempo = completadoEn <= terminaEn;
    return {
      status: aTiempo ? 'REALIZADA_A_TIEMPO' : 'REALIZADA_CON_ATRASO',
      texto: aTiempo ? 'Realizada' : 'Realizada con atraso',
      color: 'verde',
      realizable: false,
    };
  }

  // 1. REABIERTA ADMINISTRATIVA
  if (reabiertaHasta && ahora <= mismanoche(reabiertaHasta)) {
    return {
      status: 'REABIERTA',
      texto: 'REABIERTA',
      badgeTexto: 'REABIERTA',
      color: 'rojo',
      realizable: true,
      reabiertaHasta,
    };
  }

  // 2. PERIODO NORMAL
  if (ahora <= mismanoche(terminaEn)) {
    const esUltimoDiaNormal = mismoDia(ahora, terminaEn);
    if (esUltimoDiaNormal) {
      return {
        status: 'PENDIENTE',
        texto: 'ÚLTIMO DÍA PARA REALIZAR',
        badgeTexto: 'ÚLTIMO DÍA',
        color: 'rojo',
        realizable: true,
      };
    }

    return {
      status: 'PENDIENTE',
      texto: 'Disponible',
      badgeTexto: 'Disponible',
      color: 'verde',
      realizable: true,
    };
  }

  // 3. VENCIDA PERO AÚN EJECUTABLE (VENTANA TARDÍA)
  if (ahora <= mismanoche(cierreGracia)) {
    return {
      status: 'VENCIDA',
      texto: 'ATRASADA',
      badgeTexto: 'ATRASADA',
      color: 'rojo',
      realizable: true,
    };
  }

  // 4. CERRADA DEFINITIVAMENTE
  return {
    status: 'CERRADA',
    texto: '🔒 Periodo cerrado',
    badgeTexto: 'CERRADA',
    color: 'gris',
    realizable: false,
  };
};

export const listarAsignaciones = async (
  req: Request,
  res: Response,
) => {
  const { pagina, limite, saltar } = obtenerPaginacion(req.query);
  const query = esquemaQuery.parse(req.query);
  const ahora = new Date();

  const esAdmin = puedeAdministrar5S(req.autenticacion?.rol);

  if (query.tipoBandeja === 'COMODIN') {
    const usuarioAutenticado = await prisma.usuario.findUnique({
      where: { id: req.autenticacion?.usuarioId },
      select: { id: true, rol: true, esComodin: true },
    });
    if (!usuarioAutenticado || usuarioAutenticado.rol !== RolUsuario.ADMINISTRADOR || !usuarioAutenticado.esComodin) {
      throw prohibido('Solo los administradores comodín pueden consultar esta bandeja');
    }

    // Se consultan asignaciones pendientes que ya hayan iniciado.
    // El filtro de periodo realizable (ordinario + días de gracia) se aplica con infoPeriodo.realizable
    const comodinAsignaciones = await prisma.asignacionAuditoria.findMany({
      where: {
        auditorId: { not: usuarioAutenticado.id },
        estado: EstadoAsignacionAuditoria.PENDIENTE,
        objetivoAuditoria: {
          iniciaEn: { lte: ahora },
          envioResultadoId: null,
          ...(query.anio ? { anio: query.anio } : {}),
          ...(query.mes ? { mes: query.mes } : {}),
        },
      },
      include: {
        auditor: {
          select: {
            id: true,
            nombre: true,
            nombreUsuario: true,
          },
        },
        responsableCumplimiento: {
          select: {
            id: true,
            nombre: true,
            nombreUsuario: true,
          },
        },
        objetivoAuditoria: {
          include: {
            area: {
              select: {
                id: true,
                codigo: true,
                nombre: true,
                tipo: true,
              },
            },
            envioResultado: {
              include: {
                enviadoPorUsuario: {
                  select: {
                    id: true,
                    nombre: true,
                  },
                },
              },
            },
            enviosAuditoria: true,
          },
        },
      },
      orderBy: [
        { venceEn: 'asc' },
        { id: 'asc' },
      ],
    });

    const mappedComodin = comodinAsignaciones.map((asig) => {
      const infoPeriodo = obtenerEstadoEjecucion(asig, ahora);
      return {
        ...asig,
        ...mapearResultadoAuditoria(asig),
        esComodin: true,
        venceEn: new Date(asig.objetivoAuditoria.terminaEn),
        infoPeriodo,
        invitacionActiva: null,
      };
    }).filter((asig) => asig.infoPeriodo.realizable);

    return responderLista(res, mappedComodin, { pagina: 1, limite: 100, total: mappedComodin.length });
  }

  // Filter tray lists (EJECUTABLES or HISTORIAL) for the logged-in auditor
  if (query.tipoBandeja) {
    const auditorId = req.autenticacion?.usuarioId ?? 0;

    let where: Prisma.AsignacionAuditoriaWhereInput;

    if (query.tipoBandeja === 'EJECUTABLES') {
      where = {
        auditorId,
        objetivoAuditoria: {
          iniciaEn: { lte: ahora },
          ...(query.anio ? { anio: query.anio } : {}),
          ...(query.mes ? { mes: query.mes } : {}),
        },
      };
    } else {
      // HISTORIAL: Permite al auditor ver sus auditorías realizadas/asignadas
      // filtradas por año (o año+mes), manteniendo paridad exacta por (areaId, anio, mes)
      // para no traer meses donde el área perteneció a otro auditor.
      const filtroMesAnio = {
        ...(query.anio ? { anio: query.anio } : {}),
        ...(query.mes ? { mes: query.mes } : {}),
      };

      const misAsignacionesEnRango = await prisma.asignacionAuditoria.findMany({
        where: {
          auditorId,
          ...(Object.keys(filtroMesAnio).length > 0 ? { objetivoAuditoria: filtroMesAnio } : {}),
        },
        select: {
          objetivoAuditoria: {
            select: { areaId: true, anio: true, mes: true },
          },
        },
      });

      const paresUnicos = new Map<string, { areaId: number; anio: number; mes: number }>();
      for (const a of misAsignacionesEnRango) {
        const obj = a.objetivoAuditoria;
        if (!obj) continue;
        const key = `${obj.areaId}:${obj.anio}:${obj.mes}`;
        if (!paresUnicos.has(key)) {
          paresUnicos.set(key, { areaId: obj.areaId, anio: obj.anio, mes: obj.mes });
        }
      }

      const condicionesPares = [...paresUnicos.values()].map((par) => ({
        objetivoAuditoria: {
          areaId: par.areaId,
          anio: par.anio,
          mes: par.mes,
        },
      }));

      where = {
        AND: [
          Object.keys(filtroMesAnio).length > 0
            ? { objetivoAuditoria: filtroMesAnio }
            : {},
          {
            OR: [
              { auditorId },
              {
                objetivoAuditoria: {
                  envioResultado: {
                    enviadoPorUsuarioId: auditorId,
                    invalidadoEn: null,
                  },
                },
              },
              ...condicionesPares,
            ],
          },
        ],
      };
    }

    const rawAsignaciones = await prisma.asignacionAuditoria.findMany({
      where,
      include: {
        auditor: {
          select: {
            id: true,
            nombre: true,
            nombreUsuario: true,
          },
        },
        objetivoAuditoria: {
          include: {
            area: {
              select: {
                id: true,
                codigo: true,
                nombre: true,
                tipo: true,
              },
            },
            envioResultado: {
              include: {
                enviadoPorUsuario: {
                  select: {
                    id: true,
                    nombre: true,
                  },
                },
              },
            },
            enviosAuditoria: true,
          },
        },
        enlacesInvitado: {
          where: {
            revocadoEn: null,
            usadoEn: null,
            expiraEn: { gt: ahora },
          },
          select: {
            id: true,
            expiraEn: true,
            creadoEn: true,
          },
          orderBy: { creadoEn: 'desc' },
          take: 1,
        },
      },
      orderBy: [
        { venceEn: 'asc' },
        { id: 'asc' },
      ],
    });

    // Map each assignment to calculate execution status on the backend
    const rawMapped = rawAsignaciones.map((asig) => {
      const venceEnEfectiva = asig.reabiertaHasta
        ? new Date(asig.reabiertaHasta)
        : new Date(asig.objetivoAuditoria.terminaEn);
      const infoPeriodo = obtenerEstadoEjecucion(asig, ahora);
      return {
        ...asig,
        ...mapearResultadoAuditoria(asig, ahora),
        venceEn: venceEnEfectiva,
        infoPeriodo,
        invitacionActiva: asig.enlacesInvitado[0] ?? null,
      };
    });

    if (query.tipoBandeja === 'EJECUTABLES') {
      const ejecutables = rawMapped.filter((asig) => {
        if (asig.estado === EstadoAsignacionAuditoria.CANCELADA) return false;
        if (asig.objetivoAuditoria.iniciaEn > ahora) return false;
        return asig.infoPeriodo.realizable;
      });

      return responderLista(res, ejecutables, { pagina: 1, limite: 100, total: ejecutables.length });
    } else {
      const historial = rawMapped.filter((asig) => {
        if (asig.estado === EstadoAsignacionAuditoria.CANCELADA) return false;
        if (asig.estadoChip === 'NO_APLICA') return false;
        // Al filtrar por año (con o sin mes), incluir todas las asignaciones vigentes del periodo
        if (query.anio) return true;
        return (
          asig.estado === EstadoAsignacionAuditoria.COMPLETADA ||
          asig.estado === EstadoAsignacionAuditoria.VENCIDA ||
          !asig.infoPeriodo.realizable
        );
      });

      // Ordenar: año DESC, mes DESC, fecha de realización más reciente primero, luego área A→Z
      historial.sort((a, b) => {
        const anioDiff = b.objetivoAuditoria.anio - a.objetivoAuditoria.anio;
        if (anioDiff !== 0) return anioDiff;
        const mesDiff = b.objetivoAuditoria.mes - a.objetivoAuditoria.mes;
        if (mesDiff !== 0) return mesDiff;
        const timeA = a.fechaRealizacion ? new Date(a.fechaRealizacion).getTime() : 0;
        const timeB = b.fechaRealizacion ? new Date(b.fechaRealizacion).getTime() : 0;
        if (timeB !== timeA) return timeB - timeA;
        const nombreA = a.objetivoAuditoria.area?.nombre ?? '';
        const nombreB = b.objetivoAuditoria.area?.nombre ?? '';
        return nombreA.localeCompare(nombreB, 'es-MX');
      });

      // Cuando se filtra por año (con o sin mes), devolver todo sin truncar por paginación
      if (query.anio) {
        return responderLista(res, historial, { pagina: 1, limite: historial.length, total: historial.length });
      }

      const total = historial.length;
      const paginados = historial.slice(saltar, saltar + limite);

      return responderLista(res, paginados, {
        pagina,
        limite,
        total,
      });
    }
  }

  // Generic administrative behavior
  const genericWhere = {
    ...(query.estado ? { estado: query.estado } : {}),
    ...(esAdmin && query.auditorId ? { auditorId: query.auditorId } : {}),
    ...(!esAdmin ? { auditorId: req.autenticacion?.usuarioId ?? 0 } : {}),
    ...(query.objetivoAuditoriaId ? { objetivoAuditoriaId: query.objetivoAuditoriaId } : {}),
  };

  const [datos, total] = await prisma.$transaction([
    prisma.asignacionAuditoria.findMany({
      where: genericWhere,
      include: {
        auditor: {
          select: {
            id: true,
            nombre: true,
            nombreUsuario: true,
          },
        },
        objetivoAuditoria: {
          include: {
            area: {
              select: {
                id: true,
                codigo: true,
                nombre: true,
                tipo: true,
              },
            },
          },
        },
      },
      skip: saltar,
      take: limite,
      orderBy: [
        { venceEn: 'asc' },
        { id: 'asc' },
      ],
    }),
    prisma.asignacionAuditoria.count({
      where: genericWhere,
    }),
  ]);

  responderLista(res, datos, {
    pagina,
    limite,
    total,
  });
};
