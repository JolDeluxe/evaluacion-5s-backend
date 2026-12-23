import type { PrismaTransaction } from '../../db';
import { env } from '../../config/env';
import { OrigenEnvioAuditoria, TipoArea } from '../../generated/prisma/enums';
import { noEncontrado, prohibido, solicitudInvalida } from '../../utils/errores';
import { obtenerAreaIdsConDetalle, tieneDetalleDeArea } from '../../utils/areas_permitidas';
import { puedeAdministrar5S, puedeVerResultadosCompletos } from '../../utils/permisos';
import { calcularCierreConGracia, calcularResultadoMensualCanonico, derivarSituacionObjetivo, SituacionObjetivo } from '../../utils/periodos';
import { promedio } from './helper';
import { areaEsAuditableEnPeriodo } from '../areas/servicio_vigencia_area';
import { parsearRangoQuery, obtenerResultadosRangoGeneral } from './rpt_rango_helper';

const MESES = [
  'Enero',
  'Febrero',
  'Marzo',
  'Abril',
  'Mayo',
  'Junio',
  'Julio',
  'Agosto',
  'Septiembre',
  'Octubre',
  'Noviembre',
  'Diciembre',
];

type AutenticacionResultados = {
  usuarioId: number;
  rol: import('../../generated/prisma/enums').RolUsuario;
} | undefined;

type QueryMes = {
  mes?: unknown;
  anio?: unknown;
  tipoArea?: unknown;
};

export const obtenerMesResultados = (query: QueryMes) => {
  const ahora = new Date();
  const rawMes = Array.isArray(query.mes) ? query.mes[0] : query.mes;
  const rawAnio = Array.isArray(query.anio) ? query.anio[0] : query.anio;

  if (typeof rawMes === 'string' && /^\d{4}-\d{2}$/.test(rawMes)) {
    const [anioTexto, mesTexto] = rawMes.split('-');
    const anio = Number(anioTexto);
    const mes = Number(mesTexto);
    if (anio < 2020 || anio > 2100 || mes < 1 || mes > 12) {
      throw solicitudInvalida('El mes debe tener formato YYYY-MM valido');
    }
    return {
      anio,
      mes,
      clave: rawMes,
      etiqueta: `${MESES[mes - 1]} ${anio}`,
    };
  }

  if (rawMes !== undefined && String(rawMes).includes('-')) {
    throw solicitudInvalida('El mes debe tener formato YYYY-MM valido');
  }

  const anio = rawAnio === undefined ? ahora.getFullYear() : Number(rawAnio);
  const mes = rawMes === undefined ? ahora.getMonth() + 1 : Number(rawMes);

  if (!Number.isInteger(anio) || anio < 2020 || anio > 2100 || !Number.isInteger(mes) || mes < 1 || mes > 12) {
    throw solicitudInvalida('El mes debe tener formato YYYY-MM valido');
  }

  return {
    anio,
    mes,
    clave: `${anio}-${String(mes).padStart(2, '0')}`,
    etiqueta: `${MESES[mes - 1]} ${anio}`,
  };
};

export const obtenerTipoArea = (query: QueryMes) => {
  if (!query.tipoArea) return undefined;
  const raw = Array.isArray(query.tipoArea) ? query.tipoArea[0] : query.tipoArea;
  if (raw === TipoArea.ADMINISTRATIVA || raw === TipoArea.OPERATIVA) return raw;
  throw solicitudInvalida('tipoArea no es valido');
};

const construirUrlCloudinary = (publicIdCloudinary: string) => (
  `https://res.cloudinary.com/${env.CLOUDINARY_CLOUD_NAME ?? ''}/image/upload/${publicIdCloudinary}`
);

const sumarImagenes = (respuestas: { fotosAuditoria?: unknown[] }[] = []) => (
  respuestas.reduce((total, respuesta) => total + (respuesta.fotosAuditoria?.length ?? 0), 0)
);

const contarHallazgos = (respuestas: { cumple: boolean }[] = []) => (
  respuestas.filter((respuesta) => !respuesta.cumple).length
);

const envioValido = <T extends { invalidadoEn: Date | null }>(envio: T | null | undefined) => (
  envio && !envio.invalidadoEn ? envio : null
);

export type AuditorEjecutor = {
  nombre: string;
  origen: OrigenEnvioAuditoria;
  esApoyo: boolean;
  esInvitado: boolean;
  etiqueta: string | null;
} | null;

const derivarAuditorEjecutor = (envio: {
  nombreAuditorSnapshot?: string | null;
  origen?: OrigenEnvioAuditoria | null;
  enviadoPorUsuarioId?: number | null;
  enlaceInvitadoId?: number | null;
  asignacionAuditoria?: {
    auditorId?: number | null;
    auditor?: { nombre: string } | null;
  } | null;
} | null | undefined): AuditorEjecutor => {
  if (!envio || !envio.nombreAuditorSnapshot) return null;

  const esInvitado = envio.origen === OrigenEnvioAuditoria.INVITADO || Boolean(envio.enlaceInvitadoId);
  const auditorAsignadoId = envio.asignacionAuditoria?.auditorId;
  const esApoyo = !esInvitado && Boolean(
    envio.enviadoPorUsuarioId &&
    auditorAsignadoId &&
    envio.enviadoPorUsuarioId !== auditorAsignadoId
  );

  let etiqueta: string | null = null;
  const esHistorico =
    envio.nombreAuditorSnapshot.toUpperCase().includes('HISTORICO') ||
    envio.nombreAuditorSnapshot.toUpperCase().includes('HISTÓRICO') ||
    envio.nombreAuditorSnapshot.toUpperCase().includes('POWER BI') ||
    envio.nombreAuditorSnapshot.toUpperCase().includes('TALLY');

  if (esHistorico) {
    etiqueta = 'HISTÓRICO';
  } else if (esInvitado) {
    etiqueta = `Invitado: ${envio.nombreAuditorSnapshot}`;
  } else if (esApoyo) {
    etiqueta = `Apoyo: ${envio.nombreAuditorSnapshot}`;
  }

  return {
    nombre: envio.nombreAuditorSnapshot,
    origen: envio.origen ?? OrigenEnvioAuditoria.USUARIO,
    esApoyo,
    esInvitado,
    etiqueta,
  };
};

const construirPeriodoVacio = (periodo: number, referencia?: { terminaEn: Date }) => {
  let situacion: SituacionObjetivo = SituacionObjetivo.PENDIENTE;
  let estado = 'PENDIENTE';

  if (referencia) {
    const ahora = new Date();
    const cierreGracia = calcularCierreConGracia(referencia.terminaEn);

    if (ahora > cierreGracia) {
      situacion = SituacionObjetivo.NO_REALIZADA;
      estado = 'NO_REALIZADA';
    } else if (ahora > referencia.terminaEn) {
      situacion = SituacionObjetivo.ATRASADA_EN_GRACIA;
      estado = 'ATRASADA';
    }
  }

  return {
    periodo,
    completado: false,
    estado,
    situacion,
    porcentaje: null,
    puntosObtenidos: null,
    puntosPosibles: null,
    hallazgos: 0,
    imagenes: 0,
    finalizadoEn: null,
    recibidoEn: null,
    envioResultadoId: null,
    auditorEjecutor: null as AuditorEjecutor,
  };
};

type ObjetivoConAreaOpcional = Omit<Awaited<ReturnType<typeof obtenerObjetivosMes>>[number], 'area'> & {
  area?: { activo: boolean; auditableDesde: Date | null; auditableHasta: Date | null } | null;
};

export const construirPeriodoResumen = (
  objetivo: ObjetivoConAreaOpcional | undefined,
  periodo: number,
  referencia?: { terminaEn: Date },
) => {
  if (!objetivo) return construirPeriodoVacio(periodo, referencia);

  const situacion = derivarSituacionObjetivo(objetivo);
  const envio = envioValido(objetivo.envioResultado);
  if (!envio) {
    const objConArea = objetivo as typeof objetivo & { area?: { activo: boolean; auditableDesde: Date | null; auditableHasta: Date | null } };
    const esNoAplica = Boolean(
      objetivo.canceladoEn ||
      (objConArea.area && !areaEsAuditableEnPeriodo(objConArea.area, objetivo.anio, objetivo.mes, objetivo.terminaEn.getDate()))
    );

    let estadoPeriodo = 'PENDIENTE';
    let situacionPeriodo: string = situacion.situacion;

    if (esNoAplica) {
      estadoPeriodo = 'NO_APLICA';
      situacionPeriodo = 'NO_APLICA';
    } else if (situacion.situacion === SituacionObjetivo.ATRASADA_EN_GRACIA) {
      estadoPeriodo = 'ATRASADA';
    } else if (situacion.situacion === SituacionObjetivo.NO_REALIZADA) {
      estadoPeriodo = 'NO_REALIZADA';
    }
    return {
      ...construirPeriodoVacio(periodo, objetivo),
      objetivoAuditoriaId: objetivo.id,
      situacion: situacionPeriodo,
      estado: estadoPeriodo,
      cierreGracia: situacion.cierreGracia,
    };
  }

  return {
    periodo,
    objetivoAuditoriaId: objetivo.id,
    completado: true,
    porcentaje: Number(envio.porcentaje),
    puntosObtenidos: Number(envio.puntajeObtenido),
    puntosPosibles: Number(envio.puntajePosible),
    hallazgos: contarHallazgos(envio.respuestasAuditoria),
    imagenes: sumarImagenes(envio.respuestasAuditoria),
    finalizadoEn: envio.finalizadoEn,
    recibidoEn: envio.recibidoEn,
    envioResultadoId: envio.id,
    situacion: situacion.situacion,
    estado: 'REALIZADA',
    realizadaATiempo: situacion.situacion === SituacionObjetivo.REALIZADA_A_TIEMPO,
    realizadaConAtraso: situacion.situacion === SituacionObjetivo.REALIZADA_CON_ATRASO,
    terminaEn: objetivo.terminaEn,
    cierreGracia: situacion.cierreGracia,
    auditorEjecutor: derivarAuditorEjecutor(envio),
  };
};

export const construirResultadoMensualCanonico = (periodos: ReturnType<typeof construirPeriodoResumen>[]) => {
  const p1 = periodos.find((p) => p.periodo === 1);
  const p2 = periodos.find((p) => p.periodo === 2);

  const p1Score = p1?.completado && p1?.porcentaje !== null && p1?.porcentaje !== undefined ? Number(p1.porcentaje) : null;
  const p2Score = p2?.completado && p2?.porcentaje !== null && p2?.porcentaje !== undefined ? Number(p2.porcentaje) : null;

  return calcularResultadoMensualCanonico(p1Score, p2Score, p1?.estado ?? 'PENDIENTE', p2?.estado ?? 'PENDIENTE');
};

const construirEstadoArea = (periodos: ReturnType<typeof construirPeriodoResumen>[]) => {
  const todosNoAplica = periodos.every((periodo) => periodo.estado === 'NO_APLICA');
  if (todosNoAplica) return 'NO_APLICA';

  const todosRealizados = periodos.every((periodo) => periodo.completado || periodo.estado === 'REALIZADA' || periodo.estado === 'NO_APLICA');
  if (todosRealizados && periodos.some((p) => p.completado || p.estado === 'REALIZADA')) return 'REALIZADA';

  const algunoRealizado = periodos.some((periodo) => periodo.completado || periodo.estado === 'REALIZADA');
  const todosNoRealizados = periodos.every((periodo) => periodo.estado === 'NO_REALIZADA' || periodo.estado === 'NO_APLICA');
  const algunoNoRealizado = periodos.some((periodo) => periodo.estado === 'NO_REALIZADA');

  if (todosNoRealizados && algunoNoRealizado) return 'NO_REALIZADA';
  if (algunoNoRealizado && algunoRealizado) return 'INCOMPLETA';
  return 'PENDIENTE';
};

const obtenerAreaIdsPropias = async (
  tx: PrismaTransaction,
  autenticacion: AutenticacionResultados,
) => {
  if (!autenticacion) return [];
  const relaciones = await tx.usuarioArea.findMany({
    where: { usuarioId: autenticacion.usuarioId },
    select: { areaId: true },
  });
  return relaciones.map((relacion) => relacion.areaId);
};

const construirAreaDto = (
  areaId: number,
  objetivosArea: Awaited<ReturnType<typeof obtenerObjetivosMes>>,
  areaIdsPropias: number[] = [],
) => {
  const ordenados = [...objetivosArea].sort((a, b) => a.periodo - b.periodo);
  const base = ordenados[ordenados.length - 1] ?? ordenados[0];
  const periodos = [1, 2].map((periodo) => {
    const obj = ordenados.find((objetivo) => objetivo.periodo === periodo);
    const referencia = obj ?? ordenados.find(Boolean);
    return construirPeriodoResumen(obj, periodo, referencia);
  });

  const resultadoMensual = construirResultadoMensualCanonico(periodos);

  return {
    area: {
      id: areaId,
      codigo: base?.codigoAreaSnapshot ?? '',
      nombre: base?.nombreAreaSnapshot ?? '',
      tipo: base?.tipoAreaSnapshot ?? null,
      esPropia: areaIdsPropias.includes(areaId),
    },
    resultadoMensual,
    periodos,
    estadoMes: construirEstadoArea(periodos),
  };
};

const obtenerCierreMes = (objetivos: Awaited<ReturnType<typeof obtenerObjetivosMes>>) => {
  if (!objetivos.length) return null;
  const terminaEn = objetivos.reduce((latest, objetivo) => (
    objetivo.terminaEn > latest ? objetivo.terminaEn : latest
  ), objetivos[0].terminaEn);

  return {
    terminaEn,
    cierreGracia: calcularCierreConGracia(terminaEn),
  };
};

const construirEstadoMes = (
  objetivos: Awaited<ReturnType<typeof obtenerObjetivosMes>>,
  periodosCompletados: number,
  periodosProgramados: number,
) => {
  const cierre = obtenerCierreMes(objetivos);
  const ahora = new Date();
  const todosCompletos = periodosProgramados > 0 && periodosCompletados >= periodosProgramados;

  if (!cierre) {
    return {
      estado: 'SIN_PROGRAMACION',
      etiqueta: 'Sin programación',
      consolidado: false,
      mostrarResultado: false,
      mensajeResultado: 'No hay auditorías programadas para este mes',
      terminaEn: null,
      cierreGracia: null,
    };
  }

  const primerObj = objetivos[0];
  const esMesPasado = primerObj ? (primerObj.anio < ahora.getFullYear() || (primerObj.anio === ahora.getFullYear() && primerObj.mes < ahora.getMonth() + 1)) : false;

  if (todosCompletos || ahora > cierre.cierreGracia || esMesPasado) {
    return {
      estado: 'CONSOLIDADO',
      etiqueta: 'Consolidado',
      consolidado: true,
      mostrarResultado: true,
      mensajeResultado: null,
      ...cierre,
    };
  }

  return {
    estado: 'EN_CURSO',
    etiqueta: 'En curso',
    consolidado: false,
    mostrarResultado: true,
    mensajeResultado: 'Resultados parciales en tiempo real',
    ...cierre,
  };
};

const construirIncidenciasPorTipo = (
  objetivos: Awaited<ReturnType<typeof obtenerObjetivosMes>>,
) => {
  type AcumuladorIncidencia = {
    preguntaId: number;
    pregunta: string;
    seccion: string;
    areasEvaluadas: Set<number>;
    areasAfectadas: Map<number, { areaId: number; nombre: string; ocurrencias: number }>;
    evaluacionesTotales: number;
    ocurrencias: number;
  };
  const porTipo = {
    [TipoArea.ADMINISTRATIVA]: new Map<number, AcumuladorIncidencia>(),
    [TipoArea.OPERATIVA]: new Map<number, AcumuladorIncidencia>(),
  };

  for (const objetivo of objetivos) {
    const envio = envioValido(objetivo.envioResultado);
    if (!envio) continue;
    const incidencias = porTipo[objetivo.tipoAreaSnapshot];

    for (const respuesta of envio.respuestasAuditoria) {
      const pregunta = respuesta.preguntaFormulario;
      const actual = incidencias.get(pregunta.id) ?? {
        preguntaId: pregunta.id,
        pregunta: pregunta.texto,
        seccion: pregunta.seccionFormulario.nombre,
        areasEvaluadas: new Set<number>(),
        areasAfectadas: new Map<number, { areaId: number; nombre: string; ocurrencias: number }>(),
        evaluacionesTotales: 0,
        ocurrencias: 0,
      };
      actual.areasEvaluadas.add(objetivo.areaId);
      actual.evaluacionesTotales += 1;
      if (!respuesta.cumple) {
        const areaActual = actual.areasAfectadas.get(objetivo.areaId) ?? {
          areaId: objetivo.areaId,
          nombre: objetivo.nombreAreaSnapshot,
          ocurrencias: 0,
        };
        areaActual.ocurrencias += 1;
        actual.areasAfectadas.set(objetivo.areaId, areaActual);
        actual.ocurrencias += 1;
      }
      incidencias.set(pregunta.id, actual);
    }
  }

  type MapIncidencias = (typeof porTipo)[typeof TipoArea.ADMINISTRATIVA];
  const mapear = (incidencias: MapIncidencias) => (
    [...incidencias.values()]
      .filter((incidencia) => incidencia.areasAfectadas.size > 0)
      .map((incidencia) => ({
        preguntaId: incidencia.preguntaId,
        pregunta: incidencia.pregunta,
        seccion: incidencia.seccion,
        areasAfectadas: incidencia.areasAfectadas.size,
        areasEvaluadas: incidencia.areasEvaluadas.size,
        evaluacionesTotales: incidencia.evaluacionesTotales,
        ocurrencias: incidencia.ocurrencias,
        areasDetalle: [...incidencia.areasAfectadas.values()].sort((a, b) => {
          if (b.ocurrencias !== a.ocurrencias) return b.ocurrencias - a.ocurrencias;
          return a.nombre.localeCompare(b.nombre, 'es');
        }),
        porcentajeAreas: incidencia.areasEvaluadas.size
          ? (incidencia.areasAfectadas.size / incidencia.areasEvaluadas.size) * 100
          : 0,
      }))
      .sort((a, b) => {
        const porPorcentaje = b.porcentajeAreas - a.porcentajeAreas;
        if (porPorcentaje !== 0) return porPorcentaje;
        const porAreas = b.areasAfectadas - a.areasAfectadas;
        if (porAreas !== 0) return porAreas;
        return b.ocurrencias - a.ocurrencias;
      })
      .slice(0, 5)
  );

  return {
    administrativo: mapear(porTipo[TipoArea.ADMINISTRATIVA]),
    operativo: mapear(porTipo[TipoArea.OPERATIVA]),
  };
};

const obtenerObjetivosMes = async (
  tx: PrismaTransaction,
  autenticacion: AutenticacionResultados,
  filtros: { anio: number; mes: number; tipoArea?: TipoArea },
  options: { alcanceGeneral?: boolean; filtrarIncidenciasIndividuales?: boolean } = {},
) => {
  const areaIdsDetalle = options.alcanceGeneral
    ? null
    : await obtenerAreaIdsConDetalle(tx, autenticacion);

  const objetivos = await tx.objetivoAuditoria.findMany({
    where: {
      ...(areaIdsDetalle === null ? {} : { areaId: { in: areaIdsDetalle } }),
      anio: filtros.anio,
      mes: filtros.mes,
      periodo: { in: [1, 2] },
    },
    include: {
      area: {
        select: {
          activo: true,
          auditableDesde: true,
          auditableHasta: true,
        },
      },
      envioResultado: {
        include: {
          asignacionAuditoria: {
            select: {
              auditorId: true,
              auditor: { select: { nombre: true } },
            },
          },
          respuestasAuditoria: {
            select: {
              id: true,
              cumple: true,
              preguntaFormulario: {
                select: {
                  id: true,
                  texto: true,
                  seccionFormulario: {
                    select: {
                      id: true,
                      nombre: true,
                    },
                  },
                },
              },
              fotosAuditoria: { select: { id: true } },
            },
          },
        },
      },
    },
    orderBy: [
      { nombreAreaSnapshot: 'asc' },
      { periodo: 'asc' },
    ],
  });

  if (!filtros.tipoArea) {
    return objetivos;
  }

  if (options.filtrarIncidenciasIndividuales) {
    return objetivos.filter((obj) => obj.tipoAreaSnapshot === filtros.tipoArea);
  }

  // Política de clasificación por unidad areaId + anio + mes:
  // El tipo del área-mes se determina por el último periodo disponible de ese mes,
  // e incluye el conjunto completo de objetivos P1 y P2 de ese área-mes.
  const porArea = new Map<number, typeof objetivos>();
  for (const obj of objetivos) {
    const lista = porArea.get(obj.areaId) ?? [];
    lista.push(obj);
    porArea.set(obj.areaId, lista);
  }

  const areasPermitidasPorTipo = new Set<number>();
  for (const [areaId, objsArea] of porArea.entries()) {
    const ordenados = [...objsArea].sort((a, b) => a.periodo - b.periodo);
    const ultimoPeriodo = ordenados[ordenados.length - 1];
    if (ultimoPeriodo?.tipoAreaSnapshot === filtros.tipoArea) {
      areasPermitidasPorTipo.add(areaId);
    }
  }

  return objetivos.filter((obj) => areasPermitidasPorTipo.has(obj.areaId));
};

export const obtenerResultadosAreasPorAnio = async (
  tx: PrismaTransaction,
  autenticacion: AutenticacionResultados,
  rawAnio: unknown,
) => {
  const ahora = new Date();
  const anio = rawAnio === undefined ? ahora.getFullYear() : Number(rawAnio);
  if (!Number.isInteger(anio) || anio < 2020 || anio > 2100) {
    throw solicitudInvalida('El anio no es valido');
  }

  const areaIdsDetalle = await obtenerAreaIdsConDetalle(tx, autenticacion);
  const areaIdsPropias = await obtenerAreaIdsPropias(tx, autenticacion);

  const objetivos = await tx.objetivoAuditoria.findMany({
    where: {
      ...(areaIdsDetalle === null ? {} : { areaId: { in: areaIdsDetalle } }),
      anio,
      periodo: { in: [1, 2] },
    },
    include: {
      area: {
        select: {
          activo: true,
          auditableDesde: true,
          auditableHasta: true,
        },
      },
      envioResultado: {
        include: {
          asignacionAuditoria: {
            select: {
              auditorId: true,
              auditor: { select: { nombre: true } },
            },
          },
          respuestasAuditoria: {
            select: {
              id: true,
              cumple: true,
              preguntaFormulario: {
                select: {
                  id: true,
                  texto: true,
                  seccionFormulario: {
                    select: {
                      id: true,
                      nombre: true,
                    },
                  },
                },
              },
              fotosAuditoria: { select: { id: true } },
            },
          },
        },
      },
    },
    orderBy: [
      { mes: 'desc' },
      { nombreAreaSnapshot: 'asc' },
      { periodo: 'asc' },
    ],
  });

  const porMes = new Map<number, typeof objetivos>();
  for (const obj of objetivos) {
    const lista = porMes.get(obj.mes) ?? [];
    lista.push(obj);
    porMes.set(obj.mes, lista);
  }

  const mesesOrdenados = [...porMes.keys()].sort((a, b) => b - a);
  const meses = mesesOrdenados.map((numMes) => {
    const objsMes = porMes.get(numMes) ?? [];
    const objetivosPorArea = new Map<number, typeof objsMes>();
    for (const obj of objsMes) {
      const lista = objetivosPorArea.get(obj.areaId) ?? [];
      lista.push(obj);
      objetivosPorArea.set(obj.areaId, lista);
    }

    const areas = [...objetivosPorArea.entries()]
      .map(([areaId, objsArea]) => construirAreaDto(areaId, objsArea, areaIdsPropias))
      .sort((a, b) => {
        const resultadoA = a.resultadoMensual ?? -1;
        const resultadoB = b.resultadoMensual ?? -1;
        const porResultado = resultadoB - resultadoA;
        if (porResultado !== 0) return porResultado;

        const realA = a.periodos.filter((p) => p.completado).length;
        const realB = b.periodos.filter((p) => p.completado).length;
        const porRealizados = realB - realA;
        if (porRealizados !== 0) return porRealizados;

        return a.area.nombre.localeCompare(b.area.nombre, 'es');
      });

    return {
      mes: {
        anio,
        mes: numMes,
        clave: `${anio}-${String(numMes).padStart(2, '0')}`,
        etiqueta: `${MESES[numMes - 1]} ${anio}`,
      },
      areas,
    };
  });

  return {
    anio,
    alcance: puedeAdministrar5S(autenticacion?.rol) ? 'GENERAL' : 'MIS_AREAS',
    puedeVerGeneral: puedeAdministrar5S(autenticacion?.rol),
    meses,
  };
};

export const obtenerResultadosAreas = async (
  tx: PrismaTransaction,
  autenticacion: AutenticacionResultados,
  query: QueryMes,
  options: { alcanceGeneral?: boolean } = {},
) => {
  const mes = obtenerMesResultados(query);
  const tipoArea = obtenerTipoArea(query);
  const objetivos = await obtenerObjetivosMes(
    tx,
    autenticacion,
    { ...mes, tipoArea },
    options,
  );
  const areaIdsPropias = await obtenerAreaIdsPropias(tx, autenticacion);
  const objetivosPorArea = new Map<number, typeof objetivos>();

  for (const objetivo of objetivos) {
    const actuales = objetivosPorArea.get(objetivo.areaId) ?? [];
    actuales.push(objetivo);
    objetivosPorArea.set(objetivo.areaId, actuales);
  }

  const areas = [...objetivosPorArea.entries()]
    .map(([areaId, objetivosArea]) => construirAreaDto(areaId, objetivosArea, areaIdsPropias))
    .sort((a, b) => {
      const resultadoA = a.resultadoMensual ?? -1;
      const resultadoB = b.resultadoMensual ?? -1;
      const porResultado = resultadoB - resultadoA;
      if (porResultado !== 0) return porResultado;

      const realA = a.periodos.filter((p) => p.completado).length;
      const realB = b.periodos.filter((p) => p.completado).length;
      const porRealizados = realB - realA;
      if (porRealizados !== 0) return porRealizados;

      return a.area.nombre.localeCompare(b.area.nombre, 'es');
    });

  const periodos = areas.flatMap((area) => area.periodos);
  const periodosCompletados = periodos.filter((periodo) => periodo.completado);
  const periodosProgramados = periodos.length;
  const areasRealizadas = areas.filter((area) => area.estadoMes === 'REALIZADA').length;
  const areasPendientes = areas.filter((area) => area.estadoMes === 'PENDIENTE').length;
  const areasIncompletas = areas.filter((area) => area.estadoMes === 'INCOMPLETA').length;
  const areasNoRealizadas = areas.filter((area) => area.estadoMes === 'NO_REALIZADA').length;
  const periodosNoRealizados = periodos.filter((periodo) => periodo.estado === 'NO_REALIZADA').length;
  const estadoMes = construirEstadoMes(objetivos, periodosCompletados.length, periodosProgramados);

  return {
    mes,
    alcance: options.alcanceGeneral || puedeAdministrar5S(autenticacion?.rol) ? 'GENERAL' : 'MIS_AREAS',
    puedeVerGeneral: options.alcanceGeneral || puedeAdministrar5S(autenticacion?.rol),
    areas,
    estadoMes,
    resumen: {
      totalAreas: areas.length,
      areasConResultado: areas.filter((area) => area.resultadoMensual !== null).length,
      areasRealizadas,
      areasPendientes,
      areasIncompletas,
      areasNoRealizadas,
      periodosProgramados,
      periodosCompletados: periodosCompletados.length,
      periodosPendientes: Math.max(periodosProgramados - periodosCompletados.length, 0),
      periodosNoRealizados,
      avanceMes: periodosProgramados ? (periodosCompletados.length / periodosProgramados) * 100 : 0,
      hallazgos: periodos.reduce((total, periodo) => total + periodo.hallazgos, 0),
      imagenes: periodos.reduce((total, periodo) => total + periodo.imagenes, 0),
    },
  };
};

export const obtenerConjuntoElegibleRanking = (
  areas: Awaited<ReturnType<typeof obtenerResultadosAreas>>['areas'],
  tipo: TipoArea,
) => {
  const deTipo = areas.filter((a) => a.area.tipo === tipo);

  const conMensual = deTipo.filter(
    (area) => area.resultadoMensual !== null && area.resultadoMensual !== undefined,
  );

  if (conMensual.length > 0) {
    return {
      elegibles: conMensual.map((area) => ({
        area,
        resultado: area.resultadoMensual as number,
        esProvisional: false,
      })),
      rankingProvisional: false,
      periodosRequeridos: 2,
    };
  }

  return {
    elegibles: [],
    rankingProvisional: false,
    periodosRequeridos: 0,
  };
};

export const construirGanadoresPorTipo = (areas: Awaited<ReturnType<typeof obtenerResultadosAreas>>['areas']) => {
  const porTipo = (tipo: TipoArea) => {
    const { elegibles, rankingProvisional, periodosRequeridos } = obtenerConjuntoElegibleRanking(areas, tipo);

    if (!elegibles.length) {
      return { resultado: null, areas: [], rankingProvisional: false, periodosRequeridos: 0 };
    }

    // Nivel 1 — Candidatos completos: áreas que realizaron TODOS los periodos que les correspondían
    const completos = elegibles.filter(({ area }) =>
      area.periodos.every((p) => p.estado === 'NO_APLICA' || p.completado || p.estado === 'REALIZADA'),
    );

    // Nivel 2 — Fallback: si NO existe absolutamente ninguna área completa dentro de ese tipo,
    // se utilizan como candidatos las áreas que tengan al menos un periodo realizado (resultadoMensual !== null)
    const candidatos = completos.length > 0 ? completos : elegibles;

    let maxResultado = -Infinity;
    for (const c of candidatos) {
      if (c.resultado > maxResultado) {
        maxResultado = c.resultado;
      }
    }

    const coGanadores = candidatos.filter(
      (c) => Math.abs(c.resultado - maxResultado) < 1e-9,
    );

    coGanadores.sort((a, b) => a.area.area.nombre.localeCompare(b.area.area.nombre, 'es'));

    return {
      resultado: maxResultado,
      areas: coGanadores.map((g) => ({ id: g.area.area.id, nombre: g.area.area.nombre })),
      rankingProvisional,
      periodosRequeridos,
    };
  };

  return {
    administrativo: porTipo(TipoArea.ADMINISTRATIVA),
    operativo: porTipo(TipoArea.OPERATIVA),
  };
};

const construirPeoresPorTipo = (areas: Awaited<ReturnType<typeof obtenerResultadosAreas>>['areas']) => {
  const porTipo = (tipo: TipoArea) => {
    const { elegibles, rankingProvisional, periodosRequeridos } = obtenerConjuntoElegibleRanking(areas, tipo);

    if (!elegibles.length) {
      return { resultado: null, areas: [], rankingProvisional: false, periodosRequeridos: 0 };
    }

    let minResultado = Infinity;
    for (const item of elegibles) {
      if (item.resultado < minResultado) {
        minResultado = item.resultado;
      }
    }

    const peoresPorResultado = elegibles.filter(
      (item) => Math.abs(item.resultado - minResultado) < 1e-9,
    );

    peoresPorResultado.sort((a, b) => a.area.area.nombre.localeCompare(b.area.area.nombre, 'es'));

    return {
      resultado: minResultado,
      areas: peoresPorResultado.map((p) => ({ id: p.area.area.id, nombre: p.area.area.nombre })),
      rankingProvisional,
      periodosRequeridos,
    };
  };

  return {
    administrativo: porTipo(TipoArea.ADMINISTRATIVA),
    operativo: porTipo(TipoArea.OPERATIVA),
  };
};

export const obtenerResultadosGeneral = async (
  tx: PrismaTransaction,
  autenticacion: AutenticacionResultados,
  query: QueryMes & { tipo?: string; trimestre?: unknown; semestre?: unknown },
) => {
  const rango = parsearRangoQuery(query);
  if (rango.tipo !== 'mes') {
    return obtenerResultadosRangoGeneral(tx, autenticacion, query, { alcanceGeneral: true });
  }

  const data = await obtenerResultadosAreas(tx, autenticacion, query, { alcanceGeneral: true });
  const porcentajesPeriodo = data.areas.flatMap((area) => (
    area.periodos.flatMap((periodo) => (periodo.porcentaje === null ? [] : [periodo.porcentaje]))
  ));
  const objetivos = await obtenerObjetivosMes(
    tx,
    autenticacion,
    { ...data.mes, tipoArea: obtenerTipoArea(query) },
    { alcanceGeneral: true, filtrarIncidenciasIndividuales: true },
  );
  const puedeVerDetallesRestringidos = puedeVerResultadosCompletos(autenticacion?.rol);

  const ahora = new Date();
  const esMesPasado = (data.mes.anio < ahora.getFullYear()) || (data.mes.anio === ahora.getFullYear() && data.mes.mes < ahora.getMonth() + 1);
  const resultadosMensualesValidos = data.areas
    .map((a) => a.resultadoMensual)
    .filter((r): r is number => r !== null && r !== undefined);

  const hayResultadosMensuales = resultadosMensualesValidos.length > 0;
  const mostrarGeneral = esMesPasado || hayResultadosMensuales;

  const porPeriodo = [1, 2].map((periodo) => {
    const periodos = data.areas.map((area) => area.periodos.find((p) => p.periodo === periodo)).filter(Boolean);
    const completados = periodos.filter((p) => p?.completado);
    const porcentajes = periodos.flatMap((p) => (p?.porcentaje === null || p?.porcentaje === undefined ? [] : [p.porcentaje]));
    return {
      periodo,
      completados: completados.length,
      total: periodos.length,
      porcentaje: porcentajes.length ? promedio(porcentajes) : null,
    };
  });

  return {
    ...data,
    tipoRango: 'mes',
    rango,
    resultadoGeneral: mostrarGeneral && (resultadosMensualesValidos.length || porcentajesPeriodo.length)
      ? (resultadosMensualesValidos.length ? promedio(resultadosMensualesValidos) : promedio(porcentajesPeriodo))
      : null,
    porPeriodo,
    ...(puedeVerDetallesRestringidos
      ? { incidenciasPorTipo: construirIncidenciasPorTipo(objetivos) }
      : {}),
    ganadoresPorTipo: mostrarGeneral
      ? construirGanadoresPorTipo(data.areas)
      : { administrativo: { resultado: null, areas: [] }, operativo: { resultado: null, areas: [] } },
    mensajeGanadores: mostrarGeneral ? null : 'Los ganadores se definirán al contar con resultados del segundo periodo.',
    ...(puedeVerDetallesRestringidos
      ? {
          peoresPorTipo: mostrarGeneral
            ? construirPeoresPorTipo(data.areas)
            : { administrativo: { resultado: null, areas: [] }, operativo: { resultado: null, areas: [] } },
          mensajePeores: mostrarGeneral ? null : 'Los resultados se definirán al contar con resultados del segundo periodo.',
        }
      : {}),
  };
};

export const obtenerResultadoArea = async (
  tx: PrismaTransaction,
  autenticacion: AutenticacionResultados,
  areaId: number,
  query: QueryMes,
) => {
  const puedeVerDetalle = await tieneDetalleDeArea(tx, autenticacion, areaId);
  if (!puedeVerDetalle) throw prohibido('No tienes permiso para consultar esta area');

  const area = await tx.area.findUnique({ where: { id: areaId } });
  if (!area) throw noEncontrado('Area no encontrada');

  const mes = obtenerMesResultados(query);
  const objetivos = await obtenerObjetivosMes(tx, autenticacion, { ...mes });
  const objetivosArea = objetivos.filter((objetivo) => objetivo.areaId === areaId);
  const primerObj = objetivosArea[0];

  const dto = objetivosArea.length
    ? construirAreaDto(areaId, objetivosArea)
    : {
        area: {
          id: area.id,
          codigo: primerObj?.codigoAreaSnapshot ?? area.codigo,
          nombre: primerObj?.nombreAreaSnapshot ?? area.nombre,
          tipo: primerObj?.tipoAreaSnapshot ?? area.tipo,
        },
        resultadoMensual: null,
        periodos: [construirPeriodoVacio(1), construirPeriodoVacio(2)],
      };

  return {
    mes,
    ...dto,
  };
};

export const obtenerResultadoPeriodo = async (
  tx: PrismaTransaction,
  autenticacion: AutenticacionResultados,
  areaId: number,
  periodo: number,
  query: QueryMes,
) => {
  const puedeVerDetalle = await tieneDetalleDeArea(tx, autenticacion, areaId);
  if (!puedeVerDetalle) throw prohibido('No tienes permiso para consultar esta area');

  const area = await tx.area.findUnique({ where: { id: areaId } });
  if (!area) throw noEncontrado('Area no encontrada');

  const mes = obtenerMesResultados(query);
  const objetivo = await tx.objetivoAuditoria.findFirst({
    where: {
      areaId,
      anio: mes.anio,
      mes: mes.mes,
      periodo,
    },
    include: {
      envioResultado: {
        include: {
          asignacionAuditoria: {
            select: {
              auditorId: true,
              auditor: { select: { nombre: true } },
            },
          },
          respuestasAuditoria: {
            where: { cumple: false },
            include: {
              preguntaFormulario: {
                include: {
                  seccionFormulario: true,
                },
              },
              fotosAuditoria: true,
            },
          },
        },
      },
    },
  });

  const periodoResumen = construirPeriodoResumen(objetivo ?? undefined, periodo);
  const envio = envioValido(objetivo?.envioResultado);
  const hallazgos = envio
    ? envio.respuestasAuditoria.map((respuesta) => ({
        id: respuesta.id,
        seccion: {
          id: respuesta.preguntaFormulario.seccionFormulario.id,
          nombre: respuesta.preguntaFormulario.seccionFormulario.nombre,
          orden: respuesta.preguntaFormulario.seccionFormulario.orden,
        },
        pregunta: {
          id: respuesta.preguntaFormulario.id,
          texto: respuesta.preguntaFormulario.texto,
          orden: respuesta.preguntaFormulario.orden,
        },
        respuesta: 'NO',
        hallazgo: respuesta.hallazgo,
        evidencias: respuesta.fotosAuditoria.map((foto) => ({
          id: foto.id,
          publicIdCloudinary: foto.publicIdCloudinary,
          url: construirUrlCloudinary(foto.publicIdCloudinary),
          ancho: foto.ancho,
          alto: foto.alto,
          formato: foto.formato,
        })),
      }))
    : [];

  hallazgos.sort((a, b) => {
    if (a.seccion.orden !== b.seccion.orden) return a.seccion.orden - b.seccion.orden;
    return a.pregunta.orden - b.pregunta.orden;
  });

  return {
    mes,
    area: {
      id: area.id,
      codigo: area.codigo,
      nombre: area.nombre,
      tipo: area.tipo,
    },
    periodo,
    resultado: periodoResumen,
    hallazgos,
  };
};

export const assertPuedeVerEnvioResultado = async (
  tx: PrismaTransaction,
  autenticacion: AutenticacionResultados,
  envioId: number,
) => {
  const envio = await tx.envioAuditoria.findUnique({
    where: { id: envioId },
    select: { objetivoAuditoria: { select: { areaId: true } } },
  });
  if (!envio) throw noEncontrado('Envio no encontrado');

  const puedeVerDetalle = await tieneDetalleDeArea(tx, autenticacion, envio.objetivoAuditoria.areaId);
  if (!puedeVerDetalle) throw prohibido('No tienes permiso para consultar este resultado');
};
