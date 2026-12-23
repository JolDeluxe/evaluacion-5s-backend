import type { Request, Response } from 'express';
import { prisma } from '../../db';
import { responder } from '../../utils/respuesta';
import { obtenerResultadosAreas, obtenerResultadosAreasPorAnio } from './servicio';

export const resultadosAreas = async (req: Request, res: Response) => {
  const tieneAnio = req.query.anio !== undefined && req.query.anio !== '';
  const tieneMes = req.query.mes !== undefined && req.query.mes !== '';

  if (tieneAnio && !tieneMes) {
    const resultado = await obtenerResultadosAreasPorAnio(prisma, req.autenticacion, req.query.anio);
    responder(res, resultado);
    return;
  }

  const resultado = await obtenerResultadosAreas(prisma, req.autenticacion, req.query);
  responder(res, resultado);
};
