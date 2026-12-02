/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, test } from 'bun:test';
import {
  CanalNotificacion,
  EstadoAsignacionAuditoria,
  EstadoEntregaNotificacion,
  RolUsuario,
  TipoArea,
  TipoNotificacion,
} from '../generated/prisma/enums';
import { primerDiaHabilMes, mesAnteriorDe, construirSetDiasInhabiles } from '../utils/periodos';
import { evaluarElegibilidadResultados } from '../modules/resultados/elegibilidad-mensual';
import { reconciliarAsignaciones } from '../modules/notificaciones/reconciliador-asignaciones';
import { reconciliarResultados } from '../modules/notificaciones/reconciliador-resultados';
import { sincronizarDatosResultadoMensual } from '../modules/notificaciones/worker';
import { resolverTemplate } from '../modules/notificaciones/templates';
import { generarPdfResultadosGeneral } from '../modules/notificaciones/reportes/pdf-resultados';
import {
  esErrorPermanenteSmtp,
  crearNotificacionUsuario,
  crearNotificacionAsignacion,
  TIPOS_NOTIFICACION_CORREO_PERMITIDOS,
} from '../modules/notificaciones/helper';

describe('Utilidades de Fechas y Periodos', () => {
  test('primerDiaHabilMes: cuando el día 1 es lunes retorna el día 1', () => {
    const fecha = primerDiaHabilMes(2026, 6);
    expect(fecha.getFullYear()).toBe(2026);
    expect(fecha.getMonth()).toBe(5); // Junio
    expect(fecha.getDate()).toBe(1);
    expect(fecha.getDay()).toBe(1); // Lunes
  });

  test('primerDiaHabilMes: cuando el día 1 es sábado retorna el lunes 3', () => {
    const fecha = primerDiaHabilMes(2026, 8);
    expect(fecha.getFullYear()).toBe(2026);
    expect(fecha.getMonth()).toBe(7); // Agosto
    expect(fecha.getDate()).toBe(3); // Lunes 3
    expect(fecha.getDay()).toBe(1); // Lunes
  });

  test('primerDiaHabilMes: cuando el día 1 es domingo retorna el lunes 2', () => {
    const fecha = primerDiaHabilMes(2026, 3);
    expect(fecha.getFullYear()).toBe(2026);
    expect(fecha.getMonth()).toBe(2); // Marzo
    expect(fecha.getDate()).toBe(2); // Lunes 2
    expect(fecha.getDay()).toBe(1); // Lunes
  });

  test('mesAnteriorDe calcula correctamente mes anterior y cambio de año', () => {
    expect(mesAnteriorDe(2026, 9)).toEqual({ anio: 2026, mes: 8 });
    expect(mesAnteriorDe(2026, 1)).toEqual({ anio: 2025, mes: 12 });
  });
});

describe('Clasificación de Errores SMTP', () => {
  test('identifica responseCode 550/554 como errores permanentes', () => {
    expect(esErrorPermanenteSmtp({ responseCode: 550, message: 'Mailbox unavailable' })).toBe(true);
    expect(esErrorPermanenteSmtp({ responseCode: 554, message: 'Transaction failed' })).toBe(true);
  });

  test('identifica códigos Nodemailer EENVELOPE y EMESSAGE como permanentes', () => {
    expect(esErrorPermanenteSmtp({ code: 'EENVELOPE', message: 'No recipients' })).toBe(true);
    expect(esErrorPermanenteSmtp({ code: 'EMESSAGE', message: 'Message rejected' })).toBe(true);
  });

  test('identifica errores 4xx o temporales como NO permanentes', () => {
    expect(esErrorPermanenteSmtp({ responseCode: 421, message: 'Service not available' })).toBe(false);
    expect(esErrorPermanenteSmtp({ responseCode: 450, message: 'Mailbox busy' })).toBe(false);
    expect(esErrorPermanenteSmtp({ code: 'ETIMEDOUT', message: 'Connection timed out' })).toBe(false);
    expect(esErrorPermanenteSmtp({ code: 'ECONNREFUSED', message: 'Connection refused' })).toBe(false);
  });
});

class FakeDbTx {
  notificaciones: any[] = [];
  entregas: any[] = [];
  usuarios: any[] = [];
  areas: any[] = [];
  usuariosArea: any[] = [];
  objetivos: any[] = [];
  asignacionesMensuales: any[] = [];
  asignacionesAuditoria: any[] = [];
  diasInhabiles: Array<{ fecha: Date }> = [];
  onNotificacionCreate?: (args: any) => Promise<void> | void;

  diaInhabil = {
    findMany: async () => this.diasInhabiles,
  };

  area = {
    findMany: async () => this.areas,
  };

  asignacionMensual = {
    findMany: async ({ where }: any) =>
      this.asignacionesMensuales
        .filter((a) => a.anio === where.anio && a.mes === where.mes)
        .map((a) => ({
          ...a,
          auditor: this.usuarios.find((u) => u.id === a.auditorId),
        })),
  };

  usuario = {
    findMany: async (args: any) => {
      let res = [...this.usuarios];
      if (args?.where?.id?.in) {
        res = res.filter((u) => args.where.id.in.includes(u.id));
      }
      if (args?.where?.rol?.in) {
        res = res.filter((u) => args.where.rol.in.includes(u.rol));
      }
      if (args?.where?.activo !== undefined) {
        res = res.filter((u) => u.activo === args.where.activo);
      }
      return res.sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
    },
  };

  usuarioArea = {
    findMany: async (args: any) => {
      let res = [...this.usuariosArea];
      if (args?.where?.areaId?.in) {
        res = res.filter((ua) => args.where.areaId.in.includes(ua.areaId));
      }
      if (args?.where?.usuarioId !== undefined) {
        res = res.filter((ua) => ua.usuarioId === args.where.usuarioId);
      }
      return res.map((ua) => ({
        ...ua,
        usuario: this.usuarios.find((u) => u.id === ua.usuarioId),
      }));
    },
  };

  objetivoAuditoria = {
    findMany: async (args: any) => {
      let res = [...this.objetivos];
      if (args?.where?.anio !== undefined) res = res.filter((o) => o.anio === args.where.anio);
      if (args?.where?.mes !== undefined) res = res.filter((o) => o.mes === args.where.mes);
      if (args?.where?.canceladoEn === null) res = res.filter((o) => o.canceladoEn === null);
      if (args?.where?.periodo?.in) res = res.filter((o) => args.where.periodo.in.includes(o.periodo));
      return res.map((obj) => {
        const area = this.areas.find((a) => a.id === obj.areaId);
        return {
          ...obj,
          iniciaEn: obj.iniciaEn ?? new Date('2026-09-01'),
          terminaEn: obj.terminaEn ?? new Date('2026-09-15'),
          tipoAreaSnapshot: obj.tipoAreaSnapshot ?? area?.tipo ?? TipoArea.OPERATIVA,
          nombreAreaSnapshot: obj.nombreAreaSnapshot ?? area?.nombre ?? `Area ${obj.areaId}`,
          codigoAreaSnapshot: obj.codigoAreaSnapshot ?? area?.codigo ?? `A-${obj.areaId}`,
          area: area ? {
            ...area,
            usuariosArea: this.usuariosArea.filter((ua) => ua.areaId === area.id).map((ua) => ({ usuarioId: ua.usuarioId })),
          } : { id: obj.areaId, nombre: `Area ${obj.areaId}`, codigo: `A-${obj.areaId}`, tipo: TipoArea.OPERATIVA, usuariosArea: [] },
          envioResultado: obj.envioResultado ? {
            ...obj.envioResultado,
            respuestasAuditoria: obj.envioResultado.respuestasAuditoria ?? [],
          } : null,
          enviosAuditoria: obj.enviosAuditoria ?? [],
          asignacionesAuditoria: this.asignacionesAuditoria
            .filter((asig) => asig.objetivoAuditoriaId === obj.id)
            .map((asig) => ({
              ...asig,
              auditor: this.usuarios.find((u) => u.id === asig.auditorId) ?? null,
              asignacionMensual: this.asignacionesMensuales.find((am) => am.id === asig.asignacionMensualId) ?? null,
            })),
        };
      });
    },
  };

  notificacion = {
    findUnique: async (args: any) => {
      return this.notificaciones.find((n) => n.claveDedupe === args.where.claveDedupe) || null;
    },
    findMany: async (args: any) => {
      let res = [...this.notificaciones];
      if (args?.where?.usuarioId !== undefined) {
        res = res.filter((n) => n.usuarioId === args.where.usuarioId);
      }
      if (args?.where?.tipo !== undefined) {
        res = res.filter((n) => n.tipo === args.where.tipo);
      }
      return res.sort((a, b) => (b.creadoEn?.getTime() || 0) - (a.creadoEn?.getTime() || 0));
    },
    create: async (args: any) => {
      if (this.onNotificacionCreate) {
        await this.onNotificacionCreate(args);
      }
      const nuevo = { id: this.notificaciones.length + 1, ...args.data, creadoEn: new Date() };
      this.notificaciones.push(nuevo);
      return nuevo;
    },
    update: async (args: any) => {
      const idx = this.notificaciones.findIndex((n) => n.id === args.where.id);
      if (idx === -1) throw new Error('Notificacion no encontrada');
      this.notificaciones[idx] = { ...this.notificaciones[idx], ...args.data };
      return this.notificaciones[idx];
    },
  };

  entregaNotificacion = {
    findMany: async (args: any) => {
      let res = [...this.entregas];
      if (args?.where?.notificacionId?.in) {
        res = res.filter((e) => args.where.notificacionId.in.includes(e.notificacionId));
      }
      return res;
    },
    create: async (args: any) => {
      const nueva = { id: this.entregas.length + 1, ...args.data, creadoEn: new Date() };
      this.entregas.push(nueva);
      return nueva;
    },
    update: async (args: any) => {
      const idx = this.entregas.findIndex((e) => e.id === args.where.id);
      if (idx === -1) throw new Error('Entrega no encontrada');
      this.entregas[idx] = { ...this.entregas[idx], ...args.data };
      return this.entregas[idx];
    },
  };
}

describe('Reconciliador de Asignaciones Mensuales', () => {
  test('Recuperación tras apagón: si el backend estuvo apagado el primer día hábil (lunes), se recupera y crea el martes', async () => {
    const fakeTx = new FakeDbTx();

    fakeTx.usuarios = [
      { id: 10, nombre: 'Andrea Auditora', nombreUsuario: 'andrea', correo: 'andrea@empresa.com', activo: true, rol: RolUsuario.AUDITOR },
      { id: 11, nombre: 'Carlos Auditor', nombreUsuario: 'carlos', correo: 'carlos@empresa.com', activo: true, rol: RolUsuario.AUDITOR },
    ];

    fakeTx.areas = [
      { id: 1, codigo: 'A-1', nombre: 'BORDADO', tipo: TipoArea.OPERATIVA, activo: true, auditableDesde: null, auditableHasta: null, usuariosArea: [] },
      { id: 2, codigo: 'A-2', nombre: 'MANTENIMIENTO', tipo: TipoArea.OPERATIVA, activo: true, auditableDesde: null, auditableHasta: null, usuariosArea: [] },
      { id: 3, codigo: 'A-3', nombre: 'LASER', tipo: TipoArea.OPERATIVA, activo: true, auditableDesde: null, auditableHasta: null, usuariosArea: [] },
    ];

    // Objetivos del mes P1 y P2 para cada área
    fakeTx.objetivos = [
      { id: 1, areaId: 1, anio: 2026, mes: 9, periodo: 1, terminaEn: new Date('2026-09-15'), canceladoEn: null },
      { id: 2, areaId: 1, anio: 2026, mes: 9, periodo: 2, terminaEn: new Date('2026-09-30'), canceladoEn: null },
      { id: 3, areaId: 2, anio: 2026, mes: 9, periodo: 1, terminaEn: new Date('2026-09-15'), canceladoEn: null },
      { id: 4, areaId: 2, anio: 2026, mes: 9, periodo: 2, terminaEn: new Date('2026-09-30'), canceladoEn: null },
      { id: 5, areaId: 3, anio: 2026, mes: 9, periodo: 1, terminaEn: new Date('2026-09-15'), canceladoEn: null },
      { id: 6, areaId: 3, anio: 2026, mes: 9, periodo: 2, terminaEn: new Date('2026-09-30'), canceladoEn: null },
    ];

    // Asignaciones mensuales: Andrea tiene 2 áreas (BORDADO, MANTENIMIENTO), Carlos tiene 1 (LASER)
    fakeTx.asignacionesMensuales = [
      { id: 1, areaId: 1, anio: 2026, mes: 9, auditorId: 10 },
      { id: 2, areaId: 2, anio: 2026, mes: 9, auditorId: 10 },
      { id: 3, areaId: 3, anio: 2026, mes: 9, auditorId: 11 },
    ];

    fakeTx.asignacionesAuditoria = [
      { id: 1, objetivoAuditoriaId: 1, auditorId: 10, estado: EstadoAsignacionAuditoria.PENDIENTE, asignacionMensualId: 1 },
      { id: 2, objetivoAuditoriaId: 2, auditorId: 10, estado: EstadoAsignacionAuditoria.PENDIENTE, asignacionMensualId: 1 },
      { id: 3, objetivoAuditoriaId: 3, auditorId: 10, estado: EstadoAsignacionAuditoria.PENDIENTE, asignacionMensualId: 2 },
      { id: 4, objetivoAuditoriaId: 4, auditorId: 10, estado: EstadoAsignacionAuditoria.PENDIENTE, asignacionMensualId: 2 },
      { id: 5, objetivoAuditoriaId: 5, auditorId: 11, estado: EstadoAsignacionAuditoria.PENDIENTE, asignacionMensualId: 3 },
      { id: 6, objetivoAuditoriaId: 6, auditorId: 11, estado: EstadoAsignacionAuditoria.PENDIENTE, asignacionMensualId: 3 },
    ];

    // Septiembre 2026: primer día hábil fue martes 1 de septiembre.
    // El sistema estuvo apagado el 1 de septiembre y el reconciliador corre el miércoles 2 de septiembre.
    const miercoles2Sep = new Date('2026-09-02T10:00:00Z');

    const res1 = await reconciliarAsignaciones(fakeTx as any, 2026, 9, miercoles2Sep);

    // Debe haber creado notificaciones para 2 auditores
    expect(res1.creadas).toBe(2);
    expect(fakeTx.notificaciones.length).toBe(2);

    // Verificar consolidación de áreas para Andrea
    const notifAndrea = fakeTx.notificaciones.find((n) => n.usuarioId === 10);
    expect(notifAndrea).toBeDefined();
    expect(notifAndrea.tipo).toBe(TipoNotificacion.ASIGNACION_MENSUAL_CORREO);
    expect(notifAndrea.datos.areas).toEqual(['BORDADO', 'MANTENIMIENTO']);
    expect(notifAndrea.datos.urlMisAuditorias).toContain('/mis-auditorias');

    // Verificar entregas creadas
    expect(fakeTx.entregas.length).toBe(2);
    expect(fakeTx.entregas[0].estado).toBe(EstadoEntregaNotificacion.PENDIENTE);
    expect(fakeTx.entregas[0].canal).toBe(CanalNotificacion.CORREO);

    // Segunda ejecución: NO DUPLICA
    const res2 = await reconciliarAsignaciones(fakeTx as any, 2026, 9, miercoles2Sep);
    expect(res2.creadas).toBe(0);
    expect(res2.duplicadas).toBe(2);
    expect(fakeTx.notificaciones.length).toBe(2);
    expect(fakeTx.entregas.length).toBe(2);
  });

  test('Usuario sin correo: genera Notificación pero EntregaNotificacion queda CANCELADA', async () => {
    const fakeTx = new FakeDbTx();

    fakeTx.usuarios = [
      { id: 20, nombre: 'Sin Correo', nombreUsuario: 'sincorreo', correo: null, activo: true, rol: RolUsuario.AUDITOR },
    ];

    fakeTx.areas = [
      { id: 5, codigo: 'A-5', nombre: 'CORTE', tipo: TipoArea.OPERATIVA, activo: true, auditableDesde: null, auditableHasta: null, usuariosArea: [] },
    ];

    fakeTx.objetivos = [
      { id: 10, areaId: 5, anio: 2026, mes: 9, periodo: 1, terminaEn: new Date('2026-09-15'), canceladoEn: null },
      { id: 11, areaId: 5, anio: 2026, mes: 9, periodo: 2, terminaEn: new Date('2026-09-30'), canceladoEn: null },
    ];

    fakeTx.asignacionesMensuales = [
      { id: 5, areaId: 5, anio: 2026, mes: 9, auditorId: 20 },
    ];

    fakeTx.asignacionesAuditoria = [
      { id: 10, objetivoAuditoriaId: 10, auditorId: 20, estado: EstadoAsignacionAuditoria.PENDIENTE, asignacionMensualId: 5 },
      { id: 11, objetivoAuditoriaId: 11, auditorId: 20, estado: EstadoAsignacionAuditoria.PENDIENTE, asignacionMensualId: 5 },
    ];

    const res = await reconciliarAsignaciones(fakeTx as any, 2026, 9, new Date('2026-09-02T10:00:00Z'));
    expect(res.sinCorreo).toBe(1);
    expect(fakeTx.notificaciones.length).toBe(1);
    expect(fakeTx.entregas.length).toBe(1);
    expect(fakeTx.entregas[0].estado).toBe(EstadoEntregaNotificacion.CANCELADA);
    expect(fakeTx.entregas[0].ultimoError).toContain('no tiene correo');
  });
});

describe('Reconciliador de Resultados Mensuales', () => {
  test('Consolidación de áreas y envío a Administradores con y sin áreas', async () => {
    const fakeTx = new FakeDbTx();

    fakeTx.usuarios = [
      // Responsable de 2 áreas
      { id: 30, nombre: 'Andrea Resp', nombreUsuario: 'andrea_resp', correo: 'andrea.resp@empresa.com', activo: true, rol: RolUsuario.AUDITOR },
      // Administrador CON área propia
      { id: 31, nombre: 'Admin Con Area', nombreUsuario: 'admin_con_area', correo: 'admin.conarea@empresa.com', activo: true, rol: RolUsuario.ADMINISTRADOR },
      // Administrador SIN áreas
      { id: 32, nombre: 'Admin Sin Area', nombreUsuario: 'admin_sin_area', correo: 'admin.sinarea@empresa.com', activo: true, rol: RolUsuario.ADMINISTRADOR },
      // Auditor sin áreas (NO debe recibir)
      { id: 33, nombre: 'Auditor Suelto', nombreUsuario: 'auditor_suelto', correo: 'auditor.suelto@empresa.com', activo: true, rol: RolUsuario.AUDITOR },
    ];

    fakeTx.areas = [
      { id: 101, codigo: 'A-101', nombre: 'BORDADO', tipo: TipoArea.OPERATIVA, activo: true, auditableDesde: null, auditableHasta: null },
      { id: 102, codigo: 'A-102', nombre: 'MANTENIMIENTO', tipo: TipoArea.OPERATIVA, activo: true, auditableDesde: null, auditableHasta: null },
      { id: 103, codigo: 'A-103', nombre: 'ADMINISTRACION', tipo: TipoArea.ADMINISTRATIVA, activo: true, auditableDesde: null, auditableHasta: null },
    ];

    fakeTx.usuariosArea = [
      { usuarioId: 30, areaId: 101 },
      { usuarioId: 30, areaId: 102 },
      { usuarioId: 31, areaId: 103 },
    ];

    // Objetivos del mes anterior (agosto 2026) que ya pasaron días de gracia con resultados verificados
    fakeTx.objetivos = [
      {
        id: 101,
        areaId: 101,
        anio: 2026,
        mes: 8,
        periodo: 1,
        iniciaEn: new Date('2026-08-01T00:00:00Z'),
        terminaEn: new Date('2026-08-15T23:59:59Z'),
        canceladoEn: null,
        envioResultadoId: 1,
        envioResultado: { id: 1, verificadoEn: new Date('2026-08-14'), invalidadoEn: null, porcentaje: 98.0, respuestasAuditoria: [] },
      },
      {
        id: 102,
        areaId: 102,
        anio: 2026,
        mes: 8,
        periodo: 1,
        iniciaEn: new Date('2026-08-01T00:00:00Z'),
        terminaEn: new Date('2026-08-15T23:59:59Z'),
        canceladoEn: null,
        envioResultadoId: 2,
        envioResultado: { id: 2, verificadoEn: new Date('2026-08-14'), invalidadoEn: null, porcentaje: 92.0, respuestasAuditoria: [] },
      },
      {
        id: 103,
        areaId: 103,
        anio: 2026,
        mes: 8,
        periodo: 1,
        iniciaEn: new Date('2026-08-01T00:00:00Z'),
        terminaEn: new Date('2026-08-15T23:59:59Z'),
        canceladoEn: null,
        envioResultadoId: 3,
        envioResultado: { id: 3, verificadoEn: new Date('2026-08-14'), invalidadoEn: null, porcentaje: 95.0, respuestasAuditoria: [] },
      },
    ];

    // Fecha actual: 15 de septiembre 2026 (después de gracia de agosto)
    const fechaAhora = new Date('2026-09-15T10:00:00Z');

    const res = await reconciliarResultados(fakeTx as any, 2026, 8, fechaAhora);

    // Debe haber procesado a 3 usuarios: Andrea Resp (2 áreas), Admin Con Area (1 área), Admin Sin Area (0 áreas)
    // Auditor Suelto no debe haber recibido
    expect(res.creadas).toBe(3);
    expect(fakeTx.notificaciones.length).toBe(3);

    // 1. Andrea Resp: 2 áreas consolidadas
    const notifAndrea = fakeTx.notificaciones.find((n) => n.usuarioId === 30);
    expect(notifAndrea).toBeDefined();
    expect(notifAndrea.tipo).toBe(TipoNotificacion.RESULTADO_MENSUAL_CORREO);
    expect(notifAndrea.datos.areas.length).toBe(2);

    // 2. Admin Con Area: 1 correo único con sus áreas y resultado general (NO dos correos)
    const notifAdminConArea = fakeTx.notificaciones.filter((n) => n.usuarioId === 31);
    expect(notifAdminConArea.length).toBe(1);
    expect(notifAdminConArea[0].datos.areas.length).toBe(1);

    // 3. Admin Sin Area: 1 correo con resultado general y areas vacías
    const notifAdminSinArea = fakeTx.notificaciones.find((n) => n.usuarioId === 32);
    expect(notifAdminSinArea).toBeDefined();
    expect(notifAdminSinArea.datos.areas.length).toBe(0);

    // 4. Auditor Suelto: 0 notificaciones
    const notifAuditorSuelto = fakeTx.notificaciones.find((n) => n.usuarioId === 33);
    expect(notifAuditorSuelto).toBeUndefined();

    // Idempotencia: segunda ejecución no duplica
    const res2 = await reconciliarResultados(fakeTx as any, 2026, 8, fechaAhora);
    expect(res2.creadas).toBe(0);
    expect(res2.duplicadas).toBe(3);
  });

  test('Envío anticipado: cuando TODOS los objetivos computables de noviembre están completos al 2 de diciembre (antes de gracia), envía de inmediato y reejecución es idempotente', async () => {
    const fakeTx = new FakeDbTx();
    fakeTx.usuarios = [
      { id: 40, nombre: 'Responsable Bordado', nombreUsuario: 'resp_bordado', correo: 'bordado@empresa.com', activo: true, rol: RolUsuario.AUDITOR },
      { id: 41, nombre: 'Admin General', nombreUsuario: 'admin_gen', correo: 'admin@empresa.com', activo: true, rol: RolUsuario.ADMINISTRADOR },
    ];
    fakeTx.areas = [
      { id: 201, codigo: 'B-1', nombre: 'BORDADO', tipo: TipoArea.OPERATIVA, activo: true, auditableDesde: null, auditableHasta: null },
      { id: 202, codigo: 'L-1', nombre: 'LASER', tipo: TipoArea.OPERATIVA, activo: true, auditableDesde: null, auditableHasta: null },
    ];
    fakeTx.usuariosArea = [{ usuarioId: 40, areaId: 201 }];

    // Noviembre 2026 termina el lunes 30 de noviembre -> 3 días hábiles de gracia vencen el jueves 3 de diciembre 23:59:59
    fakeTx.objetivos = [
      {
        id: 2011,
        areaId: 201,
        anio: 2026,
        mes: 11,
        periodo: 1,
        iniciaEn: new Date(2026, 10, 1, 0, 0, 0, 0),
        terminaEn: new Date(2026, 10, 15, 23, 59, 59, 999),
        canceladoEn: null,
        envioResultadoId: 11,
        envioResultado: { id: 11, verificadoEn: new Date(2026, 10, 14), invalidadoEn: null, porcentaje: 96, respuestasAuditoria: [] },
      },
      {
        id: 2012,
        areaId: 201,
        anio: 2026,
        mes: 11,
        periodo: 2,
        iniciaEn: new Date(2026, 10, 16, 0, 0, 0, 0),
        terminaEn: new Date(2026, 10, 30, 23, 59, 59, 999),
        canceladoEn: null,
        envioResultadoId: 12,
        envioResultado: { id: 12, verificadoEn: new Date(2026, 11, 1), invalidadoEn: null, porcentaje: 94, respuestasAuditoria: [] },
      },
      {
        id: 2021,
        areaId: 202,
        anio: 2026,
        mes: 11,
        periodo: 2,
        iniciaEn: new Date(2026, 10, 16, 0, 0, 0, 0),
        terminaEn: new Date(2026, 10, 30, 23, 59, 59, 999),
        canceladoEn: null,
        envioResultadoId: 13,
        envioResultado: { id: 13, verificadoEn: new Date(2026, 11, 2), invalidadoEn: null, porcentaje: 90, respuestasAuditoria: [] },
      },
    ];

    // Hoy es 2 de diciembre 2026 (aún dentro de los 3 días de gracia)
    const dosDiciembre = new Date(2026, 11, 2, 10, 0, 0, 0);

    const elegibilidad = await evaluarElegibilidadResultados(fakeTx as any, 2026, 11, dosDiciembre);
    expect(elegibilidad.todosCompletos).toBe(true);
    expect(elegibilidad.todosPostGracia).toBe(false);
    expect(elegibilidad.puedeEnviar).toBe(true);
    expect(elegibilidad.motivo).toBe('COMPLETADAS_ANTICIPADAMENTE');

    // Llamado sin targetAnio/targetMes debe resolver mesAnteriorDe(2026, 12) = 2026-11
    const res1 = await reconciliarResultados(fakeTx as any, undefined, undefined, dosDiciembre);
    expect(res1.creadas).toBe(2);
    expect(res1.duplicadas).toBe(0);

    // Reejecución idempotente: no crea duplicados
    const res2 = await reconciliarResultados(fakeTx as any, undefined, undefined, dosDiciembre);
    expect(res2.creadas).toBe(0);
    expect(res2.duplicadas).toBe(2);
    expect(fakeTx.notificaciones.length).toBe(2);
  });

  test('Objetivos incompletos: espera antes de la gracia y envía al vencer los 3 días hábiles', async () => {
    const fakeTx = new FakeDbTx();
    fakeTx.usuarios = [
      { id: 50, nombre: 'Admin', nombreUsuario: 'admin50', correo: 'admin50@empresa.com', activo: true, rol: RolUsuario.ADMINISTRADOR },
    ];
    fakeTx.areas = [
      { id: 301, codigo: 'A-301', nombre: 'CORTE', tipo: TipoArea.OPERATIVA, activo: true, auditableDesde: null, auditableHasta: null },
      { id: 302, codigo: 'A-302', nombre: 'EMPAQUE', tipo: TipoArea.OPERATIVA, activo: true, auditableDesde: null, auditableHasta: null },
    ];
    fakeTx.objetivos = [
      {
        id: 3012,
        areaId: 301,
        anio: 2026,
        mes: 11,
        periodo: 2,
        iniciaEn: new Date(2026, 10, 16, 0, 0, 0, 0),
        terminaEn: new Date(2026, 10, 30, 23, 59, 59, 999),
        canceladoEn: null,
        envioResultadoId: 31,
        envioResultado: { id: 31, verificadoEn: new Date(2026, 10, 28), invalidadoEn: null, porcentaje: 91, respuestasAuditoria: [] },
      },
      {
        id: 3022,
        areaId: 302,
        anio: 2026,
        mes: 11,
        periodo: 2,
        iniciaEn: new Date(2026, 10, 16, 0, 0, 0, 0),
        terminaEn: new Date(2026, 10, 30, 23, 59, 59, 999),
        canceladoEn: null,
        envioResultadoId: null,
        envioResultado: null,
      },
    ];

    // 2 de diciembre: 1 pendiente y aún en gracia -> NO envía
    const antesDeGracia = new Date(2026, 11, 2, 12, 0, 0, 0);
    const resAntes = await reconciliarResultados(fakeTx as any, 2026, 11, antesDeGracia);
    expect(resAntes.creadas).toBe(0);
    expect(fakeTx.notificaciones.length).toBe(0);

    // 4 de diciembre: ya superó 3 días hábiles (mar 1, mié 2, jue 3) -> SÍ envía
    const despuesDeGracia = new Date(2026, 11, 4, 0, 5, 0, 0);
    const resDespues = await reconciliarResultados(fakeTx as any, 2026, 11, despuesDeGracia);
    expect(resDespues.creadas).toBe(1);
    expect(fakeTx.notificaciones.length).toBe(1);
  });

  test('Objetivos sin asignación en área vigente bloquean envío anticipado si no tienen resultado válido', async () => {
    const fakeTx = new FakeDbTx();
    fakeTx.areas = [
      { id: 401, codigo: 'A-401', nombre: 'SIN ASIGNAR', tipo: TipoArea.OPERATIVA, activo: true, auditableDesde: null, auditableHasta: null },
    ];
    // No hay registros en fakeTx.asignacionesAuditoria ni en fakeTx.asignacionesMensuales
    fakeTx.objetivos = [
      {
        id: 4012,
        areaId: 401,
        anio: 2026,
        mes: 11,
        periodo: 2,
        terminaEn: new Date(2026, 10, 30, 23, 59, 59, 999),
        canceladoEn: null,
        envioResultadoId: null,
        envioResultado: null,
      },
    ];

    const elegibilidad = await evaluarElegibilidadResultados(fakeTx as any, 2026, 11, new Date(2026, 11, 2, 9, 0, 0, 0));
    expect(elegibilidad.objetivosTotales).toBe(1);
    expect(elegibilidad.objetivosPendientes).toBe(1);
    expect(elegibilidad.puedeEnviar).toBe(false);
    expect(elegibilidad.motivo).toBe('PENDIENTE');
  });

  test('Objetivos cancelados y áreas NO_APLICA (fuera de vigencia) no bloquean el envío anticipado ni generan correos vacíos', async () => {
    const fakeTx = new FakeDbTx();
    fakeTx.areas = [
      { id: 501, codigo: 'A-501', nombre: 'VIGENTE', tipo: TipoArea.OPERATIVA, activo: true, auditableDesde: null, auditableHasta: null },
      // Área cerrada al 31 de octubre 2026 -> en noviembre es NO_APLICA
      { id: 502, codigo: 'A-502', nombre: 'CERRADA', tipo: TipoArea.OPERATIVA, activo: false, auditableDesde: null, auditableHasta: new Date('2026-10-31T23:59:59.000Z') },
    ];

    // Caso 1: Todos cancelados -> SIN_OBJETIVOS (no envía)
    fakeTx.objetivos = [
      {
        id: 5011,
        areaId: 501,
        anio: 2026,
        mes: 11,
        periodo: 2,
        terminaEn: new Date(2026, 10, 30, 23, 59, 59, 999),
        canceladoEn: new Date(2026, 10, 20),
        envioResultado: null,
      },
    ];
    const elegSoloCancelados = await evaluarElegibilidadResultados(fakeTx as any, 2026, 11, new Date(2026, 11, 2, 10, 0, 0, 0));
    expect(elegSoloCancelados.puedeEnviar).toBe(false);
    expect(elegSoloCancelados.motivo).toBe('SIN_OBJETIVOS');

    // Caso 2: 1 vigente completo + 1 cancelado + 1 NO_APLICA sin resultado -> SÍ envía anticipadamente
    fakeTx.objetivos = [
      {
        id: 5012,
        areaId: 501,
        anio: 2026,
        mes: 11,
        periodo: 2,
        terminaEn: new Date(2026, 10, 30, 23, 59, 59, 999),
        canceladoEn: null,
        envioResultadoId: 51,
        envioResultado: { id: 51, verificadoEn: new Date(2026, 10, 29), invalidadoEn: null, porcentaje: 97, respuestasAuditoria: [] },
      },
      {
        id: 5013,
        areaId: 501,
        anio: 2026,
        mes: 11,
        periodo: 1,
        terminaEn: new Date(2026, 10, 15, 23, 59, 59, 999),
        canceladoEn: new Date(2026, 10, 10),
        envioResultado: null,
      },
      {
        id: 5022,
        areaId: 502,
        anio: 2026,
        mes: 11,
        periodo: 2,
        terminaEn: new Date(2026, 10, 30, 23, 59, 59, 999),
        canceladoEn: null,
        envioResultado: null,
      },
    ];
    const elegConNoAplica = await evaluarElegibilidadResultados(fakeTx as any, 2026, 11, new Date(2026, 11, 2, 10, 0, 0, 0));
    expect(elegConNoAplica.objetivosTotales).toBe(1);
    expect(elegConNoAplica.objetivosExcluidosNoAplica).toBe(1);
    expect(elegConNoAplica.todosCompletos).toBe(true);
    expect(elegConNoAplica.puedeEnviar).toBe(true);
    expect(elegConNoAplica.motivo).toBe('COMPLETADAS_ANTICIPADAMENTE');
  });

  test('Resultado invalidado bloquea envío anticipado y resultado sustituido lo habilita', async () => {
    const fakeTx = new FakeDbTx();
    fakeTx.areas = [
      { id: 601, codigo: 'A-601', nombre: 'CALIDAD', tipo: TipoArea.OPERATIVA, activo: true, auditableDesde: null, auditableHasta: null },
    ];
    fakeTx.objetivos = [
      {
        id: 6012,
        areaId: 601,
        anio: 2026,
        mes: 11,
        periodo: 2,
        terminaEn: new Date(2026, 10, 30, 23, 59, 59, 999),
        canceladoEn: null,
        envioResultadoId: 61,
        envioResultado: { id: 61, verificadoEn: new Date(2026, 10, 29), invalidadoEn: new Date(2026, 11, 1), porcentaje: 80, respuestasAuditoria: [] },
      },
    ];

    const dosDiciembre = new Date(2026, 11, 2, 10, 0, 0, 0);
    const elegInvalidado = await evaluarElegibilidadResultados(fakeTx as any, 2026, 11, dosDiciembre);
    expect(elegInvalidado.todosCompletos).toBe(false);
    expect(elegInvalidado.puedeEnviar).toBe(false);

    // Se sustituye por un nuevo envío oficial válido
    fakeTx.objetivos[0].envioResultadoId = 62;
    fakeTx.objetivos[0].envioResultado = { id: 62, verificadoEn: new Date(2026, 11, 2), invalidadoEn: null, porcentaje: 95, respuestasAuditoria: [] };

    const elegSustituido = await evaluarElegibilidadResultados(fakeTx as any, 2026, 11, dosDiciembre);
    expect(elegSustituido.todosCompletos).toBe(true);
    expect(elegSustituido.puedeEnviar).toBe(true);
    expect(elegSustituido.motivo).toBe('COMPLETADAS_ANTICIPADAMENTE');
  });

  test('Días inhábiles registrados en BD y fines de semana extienden correctamente los 3 días hábiles de gracia', async () => {
    const fakeTx = new FakeDbTx();
    fakeTx.areas = [
      { id: 701, codigo: 'A-701', nombre: 'ALMACEN', tipo: TipoArea.OPERATIVA, activo: true, auditableDesde: null, auditableHasta: null },
    ];
    // Octubre 2026 termina el sábado 31 de octubre 2026.
    // Sin festivos: 3 días hábiles = lun 2 nov, mar 3 nov, mié 4 nov -> vence 4 nov 23:59:59.
    // Con lunes 2 de noviembre como día inhábil (@db.Date UTC): 3 días hábiles = mar 3, mié 4, jue 5 nov -> vence 5 nov 23:59:59.
    fakeTx.diasInhabiles = [{ fecha: new Date('2026-11-02T00:00:00.000Z') }];
    expect(construirSetDiasInhabiles(fakeTx.diasInhabiles).has('2026-11-02')).toBe(true);

    fakeTx.objetivos = [
      {
        id: 7012,
        areaId: 701,
        anio: 2026,
        mes: 10,
        periodo: 2,
        terminaEn: new Date(2026, 9, 31, 23, 59, 59, 999),
        canceladoEn: null,
        envioResultadoId: null,
        envioResultado: null,
      },
    ];

    // Jueves 5 de noviembre a las 10:00 AM -> aún en gracia por el día inhábil del lunes 2
    const jueves5Nov = new Date(2026, 10, 5, 10, 0, 0, 0);
    const elegJueves = await evaluarElegibilidadResultados(fakeTx as any, 2026, 10, jueves5Nov);
    expect(elegJueves.todosPostGracia).toBe(false);
    expect(elegJueves.puedeEnviar).toBe(false);

    // Viernes 6 de noviembre a las 00:05 AM -> ya superó los 3 días hábiles
    const viernes6Nov = new Date(2026, 10, 6, 0, 5, 0, 0);
    const elegViernes = await evaluarElegibilidadResultados(fakeTx as any, 2026, 10, viernes6Nov);
    expect(elegViernes.todosPostGracia).toBe(true);
    expect(elegViernes.puedeEnviar).toBe(true);
    expect(elegViernes.motivo).toBe('POST_GRACIA');
  });

  test('Manejo de P2002: colisión concurrente por claveDedupe se cuenta como duplicada; P2002 de otra restricción se propaga', async () => {
    const crearEscenarioBase = () => {
      const fakeTx = new FakeDbTx();
      fakeTx.usuarios = [
        { id: 80, nombre: 'Admin Uno', nombreUsuario: 'admin80', correo: 'admin80@empresa.com', activo: true, rol: RolUsuario.ADMINISTRADOR },
        { id: 81, nombre: 'Admin Dos', nombreUsuario: 'admin81', correo: 'admin81@empresa.com', activo: true, rol: RolUsuario.ADMINISTRADOR },
      ];
      fakeTx.areas = [
        { id: 801, codigo: 'A-801', nombre: 'ENSAMBLE', tipo: TipoArea.OPERATIVA, activo: true, auditableDesde: null, auditableHasta: null },
      ];
      fakeTx.objetivos = [
        {
          id: 8012,
          areaId: 801,
          anio: 2026,
          mes: 11,
          periodo: 2,
          terminaEn: new Date(2026, 10, 30, 23, 59, 59, 999),
          canceladoEn: null,
          envioResultadoId: 81,
          envioResultado: { id: 81, verificadoEn: new Date(2026, 10, 29), invalidadoEn: null, porcentaje: 93, respuestasAuditoria: [] },
        },
      ];
      return fakeTx;
    };

    // Caso 1: Colisión concurrente real en claveDedupe (sin meta.target, como puede devolver MariaDB adapter)
    const txColision = crearEscenarioBase();
    txColision.onNotificacionCreate = (args: any) => {
      if (args.data.usuarioId === 80) {
        // Simula que otra ejecución insertó justo antes la misma claveDedupe
        txColision.notificaciones.push({ id: 999, ...args.data, creadoEn: new Date() });
        const err = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        throw err;
      }
    };

    const resColision = await reconciliarResultados(txColision as any, 2026, 11, new Date(2026, 11, 2, 10, 0, 0, 0));
    expect(resColision.duplicadas).toBe(1);
    expect(resColision.creadas).toBe(1); // El segundo admin sí se crea normalmente

    // Caso 2: Error P2002 de OTRA restricción -> debe propagarse sin ocultarse
    const txOtraRestriccion = crearEscenarioBase();
    txOtraRestriccion.onNotificacionCreate = () => {
      const err = Object.assign(new Error('Unique constraint failed on other column'), {
        code: 'P2002',
        meta: { target: ['otra_restriccion_unica'] },
      });
      throw err;
    };

    await expect(
      reconciliarResultados(txOtraRestriccion as any, 2026, 11, new Date(2026, 11, 2, 10, 0, 0, 0)),
    ).rejects.toThrow('Unique constraint failed on other column');
  });

  test('Consistencia entre HTML y PDF: sincronizarDatosResultadoMensual refleja cambios ocurridos mientras la entrega estaba PENDIENTE y conserva respaldo si falla', async () => {
    const snapshotInicial = {
      templateName: 'monthly_results' as const,
      templateVersion: 'v1' as const,
      destinatarioNombre: 'Andrea Resp',
      mes: '2026-11',
      mesEtiqueta: 'Noviembre 2026',
      areas: [{ nombre: 'BORDADO', resultado: 82.0 }],
      resultadoGeneral: 82.0,
      urlResultados: 'https://app.test/resultados/general?tipo=mes&mes=2026-11',
    };

    // Mientras la entrega estaba PENDIENTE, se sustituyó el envío oficial de BORDADO a 96.5%
    const datosFrescos = {
      resultadoGeneral: 96.5,
      areas: [
        { area: { id: 201, nombre: 'BORDADO', codigo: 'B-1', tipo: TipoArea.OPERATIVA }, resultadoMensual: 96.5, periodos: [] },
      ],
    };

    const sincronizado = sincronizarDatosResultadoMensual(snapshotInicial, datosFrescos);
    const renderActualizado = resolverTemplate(sincronizado, {
      titulo: 'Resultados 5S — Noviembre 2026',
      mensaje: '',
      ruta: null,
    });
    expect(renderActualizado).not.toBeNull();
    expect(renderActualizado!.html).toContain('96.5%');
    expect(renderActualizado!.html).not.toContain('82.0%');

    // El PDF generado con los mismos datos frescos produce un buffer válido
    const pdfBuffer = await generarPdfResultadosGeneral(datosFrescos, 'Noviembre 2026');
    expect(pdfBuffer.length).toBeGreaterThan(500);

    // Respaldo: si falla la consulta (datosGeneral = null), conserva el snapshot original
    const respaldo = sincronizarDatosResultadoMensual(snapshotInicial, null);
    const renderRespaldo = resolverTemplate(respaldo, {
      titulo: 'Resultados 5S — Noviembre 2026',
      mensaje: '',
      ruta: null,
    });
    expect(renderRespaldo!.html).toContain('82.0%');
  });

  describe('Lista Blanca de Canales de Entrega (Whitelist CORREO)', () => {
    test('TIPOS_NOTIFICACION_CORREO_PERMITIDOS contiene únicamente los tipos autorizados para envío de correo', () => {
      expect(TIPOS_NOTIFICACION_CORREO_PERMITIDOS).toEqual([
        TipoNotificacion.ASIGNACION_MENSUAL_CORREO,
        TipoNotificacion.RESULTADO_MENSUAL_CORREO,
      ]);
    });

    test('crearNotificacionUsuario con RECORDATORIO NO crea entrega con canal CORREO', async () => {
      const entregasCreadas: Array<{ canal: CanalNotificacion; destinoSnapshot: string }> = [];
      const mockTx = {
        notificacion: {
          upsert: async (args: any) => ({ id: 101, ...args.create }),
        },
        suscripcionPush: {
          findMany: async () => [],
        },
        entregaNotificacion: {
          upsert: async (args: any) => {
            entregasCreadas.push(args.create);
            return { id: 1, ...args.create };
          },
        },
      };

      await crearNotificacionUsuario(mockTx as any, {
        usuario: { id: 10, correo: 'auditor@cuadra.com.mx' },
        claveDedupe: 'recordatorio:test:1',
        tipo: TipoNotificacion.RECORDATORIO,
        titulo: 'Recordatorio de auditoría',
        mensaje: 'Faltan pocos días',
      });

      const entregaCorreo = entregasCreadas.find((e) => e.canal === CanalNotificacion.CORREO);
      expect(entregaCorreo).toBeUndefined();
      expect(entregasCreadas.length).toBe(0);
    });

    test('crearNotificacionUsuario con AUDITORIA_VENCIDA NO crea entrega con canal CORREO', async () => {
      const entregasCreadas: Array<{ canal: CanalNotificacion; destinoSnapshot: string }> = [];
      const mockTx = {
        notificacion: {
          upsert: async (args: any) => ({ id: 102, ...args.create }),
        },
        suscripcionPush: {
          findMany: async () => [],
        },
        entregaNotificacion: {
          upsert: async (args: any) => {
            entregasCreadas.push(args.create);
            return { id: 2, ...args.create };
          },
        },
      };

      await crearNotificacionUsuario(mockTx as any, {
        usuario: { id: 11, correo: 'auditor2@cuadra.com.mx' },
        claveDedupe: 'vencida:test:1',
        tipo: TipoNotificacion.AUDITORIA_VENCIDA,
        titulo: 'Auditoría vencida',
        mensaje: 'Tu auditoría ha vencido',
      });

      const entregaCorreo = entregasCreadas.find((e) => e.canal === CanalNotificacion.CORREO);
      expect(entregaCorreo).toBeUndefined();
      expect(entregasCreadas.length).toBe(0);
    });

    test('crearNotificacionUsuario con ASIGNACION_MENSUAL_CORREO SÍ crea entrega con canal CORREO', async () => {
      const entregasCreadas: Array<{ canal: CanalNotificacion; destinoSnapshot: string }> = [];
      const mockTx = {
        notificacion: {
          upsert: async (args: any) => ({ id: 103, ...args.create }),
        },
        suscripcionPush: {
          findMany: async () => [],
        },
        entregaNotificacion: {
          upsert: async (args: any) => {
            entregasCreadas.push(args.create);
            return { id: 3, ...args.create };
          },
        },
      };

      await crearNotificacionUsuario(mockTx as any, {
        usuario: { id: 12, correo: 'auditor3@cuadra.com.mx' },
        claveDedupe: 'asignacion_mensual:test:1',
        tipo: TipoNotificacion.ASIGNACION_MENSUAL_CORREO,
        titulo: 'Asignación mensual',
        mensaje: 'Tienes asignaciones para este mes',
      });

      const entregaCorreo = entregasCreadas.find((e) => e.canal === CanalNotificacion.CORREO);
      expect(entregaCorreo).toBeDefined();
      expect(entregaCorreo?.destinoSnapshot).toBe('auditor3@cuadra.com.mx');
    });

    test('crearNotificacionUsuario con RESULTADO_MENSUAL_CORREO SÍ crea entrega con canal CORREO', async () => {
      const entregasCreadas: Array<{ canal: CanalNotificacion; destinoSnapshot: string }> = [];
      const mockTx = {
        notificacion: {
          upsert: async (args: any) => ({ id: 104, ...args.create }),
        },
        suscripcionPush: {
          findMany: async () => [],
        },
        entregaNotificacion: {
          upsert: async (args: any) => {
            entregasCreadas.push(args.create);
            return { id: 4, ...args.create };
          },
        },
      };

      await crearNotificacionUsuario(mockTx as any, {
        usuario: { id: 13, correo: 'auditor4@cuadra.com.mx' },
        claveDedupe: 'resultado_mensual:test:1',
        tipo: TipoNotificacion.RESULTADO_MENSUAL_CORREO,
        titulo: 'Resultados mensuales',
        mensaje: 'Resultados del mes publicados',
      });

      const entregaCorreo = entregasCreadas.find((e) => e.canal === CanalNotificacion.CORREO);
      expect(entregaCorreo).toBeDefined();
      expect(entregaCorreo?.destinoSnapshot).toBe('auditor4@cuadra.com.mx');
    });

    test('crearNotificacionUsuario con esCanario=true permite canal CORREO para cualquier tipo', async () => {
      const entregasCreadas: Array<{ canal: CanalNotificacion; destinoSnapshot: string }> = [];
      const mockTx = {
        notificacion: {
          upsert: async (args: any) => ({ id: 105, ...args.create }),
        },
        suscripcionPush: {
          findMany: async () => [],
        },
        entregaNotificacion: {
          upsert: async (args: any) => {
            entregasCreadas.push(args.create);
            return { id: 5, ...args.create };
          },
        },
      };

      await crearNotificacionUsuario(mockTx as any, {
        usuario: { id: 14, correo: 'canario@cuadra.com.mx' },
        claveDedupe: 'canario:test:1',
        tipo: TipoNotificacion.SISTEMA,
        titulo: 'Prueba canario',
        mensaje: 'Mensaje canario de prueba',
        esCanario: true,
      });

      const entregaCorreo = entregasCreadas.find((e) => e.canal === CanalNotificacion.CORREO);
      expect(entregaCorreo).toBeDefined();
      expect(entregaCorreo?.destinoSnapshot).toBe('canario@cuadra.com.mx');
    });

    test('crearNotificacionAsignacion con NUEVA_ASIGNACION NO crea entrega con canal CORREO', async () => {
      const entregasCreadas: Array<{ canal: CanalNotificacion; destinoSnapshot: string }> = [];
      const mockTx = {
        notificacion: {
          upsert: async (args: any) => ({ id: 106, ...args.create }),
        },
        suscripcionPush: {
          findMany: async () => [],
        },
        entregaNotificacion: {
          upsert: async (args: any) => {
            entregasCreadas.push(args.create);
            return { id: 6, ...args.create };
          },
        },
      };

      await crearNotificacionAsignacion(
        {
          id: 501,
          auditorId: 15,
          objetivoAuditoria: {
            nombreAreaSnapshot: 'Corte y Preparación',
          },
          auditor: {
            id: 15,
            correo: 'auditor_asignacion@cuadra.com.mx',
          },
        } as any,
        mockTx as any,
      );

      const entregaCorreo = entregasCreadas.find((e) => e.canal === CanalNotificacion.CORREO);
      expect(entregaCorreo).toBeUndefined();
    });
  });
});