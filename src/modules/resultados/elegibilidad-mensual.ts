import type { PrismaTransaction } from '../../db';
import { prisma } from '../../db';
import {
  calcularCierreConGracia,
  construirSetDiasInhabiles,
  tieneEnvioResultadoValido,
} from '../../utils/periodos';
import { areaEsAuditableEnPeriodo } from '../areas/servicio_vigencia_area';

export type MotivoElegibilidadResultados =
  | 'SIN_OBJETIVOS'
  | 'COMPLETADAS_ANTICIPADAMENTE'
  | 'POST_GRACIA'
  | 'PENDIENTE';

export type ResultadoElegibilidadMensual = {
  objetivosTotales: number;
  objetivosCompletados: number;
  objetivosPendientes: number;
  objetivosExcluidosNoAplica: number;
  todosCompletos: boolean;
  todosPostGracia: boolean;
  puedeEnviar: boolean;
  motivo: MotivoElegibilidadResultados;
};

/**
 * Evalúa si los resultados mensuales de un mes/año están listos para generar
 * notificaciones de correo (`RESULTADO_MENSUAL_CORREO`).
 *
 * Reglas:
 * - Solo considera objetivos activos (`canceladoEn: null`) cuya área sea auditable
 *   en el periodo (`areaEsAuditableEnPeriodo`). Los cancelados y los `NO_APLICA` se excluyen.
 * - Condición A (`todosCompletos`): Todos los objetivos computables cuentan con
 *   un `envioResultado` válido (`tieneEnvioResultadoValido`).
 * - Condición B (`todosPostGracia`): Todos los objetivos computables superaron
 *   su `terminaEn` + 3 días hábiles de gracia, respetando la tabla `dias_inhabiles`.
 * - Se habilita el envío (`puedeEnviar = true`) cuando existen objetivos computables
 *   y se cumple `todosCompletos || todosPostGracia`.
 */
export const evaluarElegibilidadResultados = async (
  tx: PrismaTransaction | typeof prisma = prisma,
  anio: number,
  mes: number,
  ahora = new Date(),
): Promise<ResultadoElegibilidadMensual> => {
  const diasInhabiles = tx.diaInhabil?.findMany
    ? await tx.diaInhabil.findMany({ select: { fecha: true } })
    : [];
  const diasInhabilesSet = construirSetDiasInhabiles(diasInhabiles);

  const objetivos = await tx.objetivoAuditoria.findMany({
    where: { anio, mes, canceladoEn: null },
    select: {
      id: true,
      anio: true,
      mes: true,
      terminaEn: true,
      envioResultado: {
        select: {
          id: true,
          verificadoEn: true,
          invalidadoEn: true,
          porcentaje: true,
        },
      },
      area: {
        select: {
          activo: true,
          auditableDesde: true,
          auditableHasta: true,
        },
      },
    },
  });

  const objetivosComputables = objetivos.filter((obj) => (
    !obj.area
    || areaEsAuditableEnPeriodo(obj.area, obj.anio, obj.mes, obj.terminaEn.getDate())
  ));

  const objetivosExcluidosNoAplica = objetivos.length - objetivosComputables.length;

  if (objetivosComputables.length === 0) {
    return {
      objetivosTotales: 0,
      objetivosCompletados: 0,
      objetivosPendientes: 0,
      objetivosExcluidosNoAplica,
      todosCompletos: false,
      todosPostGracia: false,
      puedeEnviar: false,
      motivo: 'SIN_OBJETIVOS',
    };
  }

  const objetivosCompletados = objetivosComputables.filter(
    (obj) => tieneEnvioResultadoValido(obj),
  ).length;
  const objetivosPendientes = objetivosComputables.length - objetivosCompletados;

  const todosCompletos = objetivosPendientes === 0;
  const todosPostGracia = objetivosComputables.every(
    (obj) => ahora > calcularCierreConGracia(obj.terminaEn, diasInhabilesSet),
  );
  const puedeEnviar = todosCompletos || todosPostGracia;

  let motivo: MotivoElegibilidadResultados = 'PENDIENTE';
  if (todosCompletos && !todosPostGracia) {
    motivo = 'COMPLETADAS_ANTICIPADAMENTE';
  } else if (todosPostGracia) {
    motivo = 'POST_GRACIA';
  }

  return {
    objetivosTotales: objetivosComputables.length,
    objetivosCompletados,
    objetivosPendientes,
    objetivosExcluidosNoAplica,
    todosCompletos,
    todosPostGracia,
    puedeEnviar,
    motivo,
  };
};
