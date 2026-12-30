/**
 * gestion-tga · Apps Script de la planilla ESPEJO
 * Spreadsheet: https://docs.google.com/spreadsheets/d/1M7NedFVQU4aGdN6JU5-QgxEYJTEm-iRjN9eOkIrifPQ/edit
 *
 * Hoja: la primera de la planilla (donde está pegado el IMPORTRANGE de "stock"
 * de la planilla madre 1KvuRZzH...). Si el día de mañana hay varias hojas y la
 * de stock no es la primera, se busca por nombre 'stock'.
 *
 * Mapa de columnas (A..P) — espejo de la hoja "stock" de la planilla madre:
 *   A  serie
 *   B  fecha fc
 *   C  unidad (modelo + versión)
 *   D  color
 *   E  monto fc
 *   F  pago unidad (PAGA / fecha / vacío)
 *   G  vendido (modelo o NA / #N/A)
 *   H  Oferta actual
 *   I  rdo actual (%)
 *   J  lista
 *   K  dto actual (%)
 *   L  dto pedido (%)
 *   M  rdo con dto pedido (%)
 *   N  precio pedido
 *   O  rdo con precio pedido (%)  [el header en la planilla dice "rdo con dto pedido" — Fer dijo que es typo]
 *   P  EXPOSICION (ENTRE RIOS / INDEPENDENCIA / vacío)
 *
 * Publicación: Deploy → Web app · Execute as: Me · Who: Anyone (con token)
 */

// ── Acceso ──────────────────────────────────────────────────────────────────
// El `token` que llega (query o body) es UNO de estos dos:
//   1. La sesión firmada del SSO del portal: "usuario.exp.sig", donde
//      sig = hex(HMAC_SHA256("usuario.exp", app_config.tga_session_secret)).
//      Es la misma firma que emite login_tasador y viaja en la cookie tga_session.
//      "usuario" es el DUEÑO de la firma (session_usuario si hay impersonación).
//   2. El token de servidor (app_config.gestion_server_token) para consumidores
//      server-side: portal-precios, simulador VWFS, facturas-vw, listas-precios.
// Ningún secreto vive en este archivo (el repo es público).

// Quiénes pueden usar este backend con su sesión: los de gestion.titogonzalez.online
// (dueños + mgerez de Adm. ventas) y los de saldos.titogonzalez.online, que lee
// compras_vw / flujo de acá (marianom, vreyna).
const USUARIOS_SESION = ['fngonzalez', 'fgonzalez', 'cgonzalez', 'mgerez', 'marianom', 'vreyna'];

// Lee una clave de app_config (wjfgl) con la service key. Cacheada 6 h: el
// secreto casi nunca cambia y así no gastamos urlfetch por request.
function _appConfig_(clave) {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('cfg_' + clave);
  if (hit) return hit;
  const svc = PropertiesService.getScriptProperties().getProperty('SUPA_SERVICE');
  if (!svc) return '';
  const res = UrlFetchApp.fetch(SUPA_URL + '/app_config?clave=eq.' + encodeURIComponent(clave) + '&select=valor',
    { headers: { apikey: svc, Authorization: 'Bearer ' + svc }, muteHttpExceptions: true });
  if (res.getResponseCode() >= 300) return '';
  const rows = JSON.parse(res.getContentText());
  const v = (rows && rows[0] && rows[0].valor) ? String(rows[0].valor) : '';
  if (v) cache.put('cfg_' + clave, v, 21600);
  return v;
}

// Devuelve el usuario dueño de la firma si la sesión es válida y vigente, o null.
function verificarSesionTGA_(tok) {
  tok = String(tok || '').trim();
  const i = tok.lastIndexOf('.');
  if (i < 0) return null;
  const cuerpo = tok.slice(0, i), sig = tok.slice(i + 1).toLowerCase();
  const j = cuerpo.lastIndexOf('.');
  if (j <= 0) return null;
  const exp = Number(cuerpo.slice(j + 1));
  if (!exp || exp < Math.floor(Date.now() / 1000)) return null;
  const secret = _appConfig_('tga_session_secret');
  if (!secret) return null;
  const hex = Utilities.computeHmacSha256Signature(cuerpo, secret)
    .map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
  return hex === sig ? cuerpo.slice(0, j) : null;
}

function _autorizado_(tok) {
  tok = String(tok || '').trim();
  if (!tok) return false;
  const srv = _appConfig_('gestion_server_token');
  if (srv && tok === srv) return true;
  const u = verificarSesionTGA_(tok);
  return !!u && USUARIOS_SESION.indexOf(u.toLowerCase()) >= 0;
}

// Flete y Formularios: total fijo que la oferta del portal trae incluido.
// Para comparar contra factura+accesorios hay que descontárselo a la oferta.
// Desde el 02-10-2026 el FyF estándar pasa de 1.110.000 a 1.300.000. FYF es el
// VIGENTE (precio de vidriera / reparto de hoy). Para comparar contra una PV
// existente usar _fyfVigente(fechaPV) / _esFyfStd(importe, fechaPV): las PVs
// anteriores al cambio siguen con 1.110.000.
const FYF_CAMBIO_DESDE = '2026-10-02';
const FYF_VIEJO = 1110000;
const FYF_NUEVO = 1300000;
const FYF = FYF_NUEVO;
function _fyfVigente(fecha) {
  const f = String(fecha || '').slice(0, 10);
  return (f && f >= FYF_CAMBIO_DESDE) ? FYF_NUEVO : FYF_VIEJO;
}
// ¿El importe es el FyF estándar de esa PV? Sin fecha a mano, o con PV de antes del
// fin de la transición (octubre-2026, decisión de Fer), acepta ambos valores: así los
// primeros días no salen falsas alarmas si se carga el FyF viejo en una PV nueva o al revés.
const FYF_TRANSICION_HASTA = '2026-11-01';
// ±5.000: un FyF redondeado para cerrar el total de la PV no es accesorio (PV 08173/1: 1.300.264). Fer, 20-10-2026. Espejo de gestion-next lib/fyf.ts.
const FYF_TOLERANCIA = 5000;
function _esFyfStd(imp, fecha) {
  const n = Math.round(Number(imp) || 0);
  const f = String(fecha || '').slice(0, 10);
  if (!f || f < FYF_TRANSICION_HASTA) return Math.abs(n - FYF_VIEJO) <= FYF_TOLERANCIA || Math.abs(n - FYF_NUEVO) <= FYF_TOLERANCIA;
  return Math.abs(n - _fyfVigente(fecha)) <= FYF_TOLERANCIA;
}

// Tolerancia en pesos para considerar "vendió al baratito" (igual). Fuera de
// este margen cae a 'mejor' (cliente pagó más) o 'peor' (cliente pagó menos).
const BARATITO_TOLERANCIA = 10000;

// Mes mínimo desde el cual mostramos ventas (los anteriores no se incluyen
// porque los números no estaban alineados todavía).
const VENTAS_MES_MINIMO = '2026-03';

// Mes mínimo de patentamientos (Fer pidió desde abril).
const PATENTAMIENTOS_MES_MINIMO = '2026-04';

// Vendedores oficiales — siempre aparecen en el ranking del mes aunque
// tengan 0 ventas. El orden acá no importa (el ranking se ordena por
// cantidad descendente en el frontend).
const VENDEDORES_OFICIALES = [
  'Jorge Fazzini', 'Jose Castro', 'Marta Castro', 'Antonio Loisi',
  'Ines Alonso', 'Gisela Buena', 'Tomas Bandiera', 'Julian Naddeo', 'TG',
];

function doGet(e) {
  const params = (e && e.parameter) || {};
  if (!_autorizado_(params.token)) {
    return jsonResponse({ error: 'forbidden' });
  }

  const tipo  = String(params.tipo  || 'stock').toLowerCase();
  const fresh = String(params.fresh || '') === '1';
  try {
    if (tipo === 'stockhist')       return jsonResponse(_cached('stockhist', CACHE_TTL_SEC, fresh, getStockHist)); // monto/fecha/color/nombre históricos congelados (para Stock Oversoft)
    if (tipo === 'ventasv2')        return jsonResponse(_cachedBig('ventasv2', CACHE_TTL_WARM, fresh, getVentasV2)); // ventas (>100KB, ~15-20 fetches): cache chunked + precalentado. Mes actual por fórmula (Oversoft+BT) + meses cerrados congelados (ventas_hist)
    if (tipo === 'congelarmes')     return jsonResponse(congelarMes(String(params.mes || ''))); // congela (guarda) el resultado de la fórmula de un mes
    if (tipo === 'instalartriggercongelar') return jsonResponse(instalarTriggerCongelar()); // trigger mensual: congela el mes que cierra
    if (tipo === 'instalarprecalentado')    return jsonResponse({ msg: instalarPrecalentado() }); // (re)instala el trigger de 10' + calienta el cache ya
    if (tipo === 'patentamientos')  return jsonResponse(_cached('patentamientos', CACHE_TTL_SEC, fresh, getPatentamientos));
    if (tipo === 'incentivos')      return jsonResponse(_cached('incentivos_' + (params.mes || ''), CACHE_TTL_SEC, fresh, () => getIncentivos(params)));
    if (tipo === 'pagosvw')         return jsonResponse(getPagosVW(params));      // sin cache
    if (tipo === 'objetivos')         return jsonResponse(getObjetivosPat());       // sin cache (es chico)
    if (tipo === 'objetivoscompras')  return jsonResponse(getObjetivosCompras());   // sin cache (es chico)
    if (tipo === 'repartocomprado')   return jsonResponse(getRepartoComprado());     // sin cache (en vivo): reparto de precios no facturado aún
    if (tipo === 'reparto')           return jsonResponse(getReparto());             // sin cache (en vivo): panel operativo de reparto VW
    if (tipo === 'industria')         return jsonResponse(getIndustria());          // sin cache (es chico)
    if (tipo === 'oversoft')        return jsonResponse(getOversoft(params));     // proxy a la réplica Supabase
    if (tipo === 'oversoftsync')    return jsonResponse(getOversoftSync() || { iso: null, ok: false }); // sello de última sincronización de la réplica (indicador global)
    if (tipo === 'saldoscompras')   return jsonResponse(_cached('saldoscompras', CACHE_TTL_SEC, fresh, getSaldosCompras)); // proxy a saldos-tga (paga/impaga + vencimiento)
    if (tipo === 'precios')         return jsonResponse(_cached('precios', CACHE_TTL_SEC, fresh, getPreciosActualBT)); // espejo de precios/ganancia de "Actual BT"
    if (tipo === 'precioslista')    return jsonResponse(getPreciosLista(String(params.mes || ''))); // precios_lista (lista+costo) editable en el portal — reemplaza "Actual BT"
    if (tipo === 'motor')           return jsonResponse(_cached('motor', CACHE_TTL_SEC, fresh, getBaratitoMotor));     // MOTOR: calcula desde Supabase (no la planilla)
    if (tipo === 'snapshotbt')      return jsonResponse(snapshotBTMensual(String(params.mes || '') || null, String(params.hoja || '') || null, String(params.dry || '') === '1', true)); // sync MANUAL de la BT a Supabase (force=true; el automático está apagado)
    if (tipo === 'admventas')       return jsonResponse(_cachedBig('admventas', CACHE_TTL_WARM, fresh, getAdmVentas)); // adm de ventas (~490KB): cache chunked + precalentado. Oversoft + campos manuales
    if (tipo === 'conciliagastos')  return jsonResponse(_cached('conciliagastos_' + (params.mes || ''), CACHE_TTL_SEC, fresh, () => getConciliacionGastos(params))); // gastos reales por PV + conciliación (sellado/quebranto/faltantes)
    if (tipo === 'facturacion')     return jsonResponse(_cached('facturacion_' + (params.mes || ''), CACHE_TTL_SEC, fresh, () => getFacturas(params))); // triángulo factura VW (facturas_vw) vs Oversoft vs compras_vw vs reparto
    if (tipo === 'gastosmap')       return jsonResponse(_cached('gastosmap', CACHE_TTL_SEC, fresh, getGastosMap)); // mapa pv→gasto (total+desglose+líneas) de TODOS los meses con control; lo consumen Ventas y Adm.ventas
    if (tipo === 'migraradmventas') return jsonResponse(migrarAdmVentasDesdeHoja()); // una-vez: vuelca lo ya cargado en la hoja a adm_ventas
    if (tipo === 'comprasvw')       return jsonResponse(_cachedBig('comprasvw', CACHE_TTL_WARM, fresh, getComprasVW)); // compras a VW (>100KB) → cache chunked + precalentado
    if (tipo === 'migrarcomprasvw') return jsonResponse(migrarComprasVW()); // una-vez: vuelca lo de saldos (>=2026) a compras_vw, conciliado con Oversoft
    if (tipo === 'flujo')           return jsonResponse(_cached('flujo', CACHE_TTL_SEC, fresh, getFlujoFinanciero)); // flujo de caja: cobros pendientes (ingresos) vs pagos a VW (egresos)
    if (tipo === 'exposicion')      return jsonResponse(getExposicion());          // stock en exposición por salón (tabla exposicion_unidades, wjfgl)
    if (tipo === 'unidades')        return jsonResponse(_cached('unidades', CACHE_TTL_SEC, fresh, getStockUnidades)); // stock por CHASIS enriquecido (modelo BT, color, antigüedad) para precio especial por unidad
    if (tipo === 'analisisstock')   return jsonResponse(_cached('analisisstock', CACHE_TTL_SEC, fresh, getAnalisisStock)); // stock por modelo+color + rotación 6 meses + meses de stock
    return jsonResponse({ error: 'tipo desconocido: ' + tipo });
  } catch (err) {
    return jsonResponse({ error: String(err && err.message || err) });
  }
}

// Stock en exposición por salón (tabla exposicion_unidades en wjfgl). Solo lectura.
// La marca de "vendida" la mantiene fresca el cron del portal (cada 15 min) que cruza Oversoft.
function getExposicion() {
  const rows = _supaGet('/exposicion_unidades?select=serie,salon,unidad,color,fecha_fc,vendida,fecha_venta,avisada_venta,activa,reemplaza_a,reemplazada_por&activa=eq.true&order=salon.asc,vendida.desc,serie.asc');
  return { unidades: rows, updatedAt: new Date().toISOString() };
}

// Secret compartido para invocar las Edge Functions de aviso (server-side, no se expone al browser).
const EXPO_NOTIF_SECRET = 'expo_c56bc3bcc9ea657f34cf6c6ccc3b18a62e18e2d1';

// Repone una unidad de exposición vendida por otra del stock libre: da de baja la vieja,
// alta la nueva (mismo salón) y dispara el WhatsApp de reemplazo (template exposicion_reemplazo).
// Params: serie_vieja, serie_nueva, unidad_nueva, color_nueva.
function reponerExposicion(params) {
  const serieVieja  = String(params.serie_vieja  || '').trim();
  const serieNueva  = String(params.serie_nueva  || '').trim();
  const unidadNueva = String(params.unidad_nueva || '').trim();
  const colorNueva  = String(params.color_nueva  || '').trim();
  if (!serieVieja || !serieNueva || !unidadNueva) return { error: 'faltan datos (serie_vieja, serie_nueva, unidad_nueva)' };
  if (serieVieja === serieNueva) return { error: 'la serie nueva no puede ser igual a la vieja' };

  const svc = PropertiesService.getScriptProperties().getProperty('SUPA_SERVICE');
  if (!svc) return { error: 'SUPA_SERVICE no configurado' };
  const hW = { apikey: svc, Authorization: 'Bearer ' + svc, 'Content-Type': 'application/json' };

  // 1) leer la vieja (activa)
  const viejas = _supaGet('/exposicion_unidades?select=salon,unidad,color&serie=eq.' + encodeURIComponent(serieVieja) + '&activa=eq.true&limit=1');
  if (!viejas || !viejas.length) return { error: 'no se encontró la unidad a reponer (serie ' + serieVieja + ')' };
  const vieja = viejas[0];

  // 2) baja de la vieja
  const r1 = UrlFetchApp.fetch(SUPA_URL + '/exposicion_unidades?serie=eq.' + encodeURIComponent(serieVieja) + '&activa=eq.true', {
    method: 'patch', headers: hW, muteHttpExceptions: true,
    payload: JSON.stringify({ activa: false, reemplazada_por: serieNueva })
  });
  if (r1.getResponseCode() >= 300) return { error: 'error dando de baja la vieja: ' + r1.getContentText().slice(0, 200) };

  // 3) alta de la nueva (mismo salón)
  const r2 = UrlFetchApp.fetch(SUPA_URL + '/exposicion_unidades', {
    method: 'post', headers: Object.assign({}, hW, { Prefer: 'return=minimal' }), muteHttpExceptions: true,
    payload: JSON.stringify([{ serie: serieNueva, salon: vieja.salon, unidad: unidadNueva, color: colorNueva, vendida: false, avisada_venta: false, activa: true, reemplaza_a: serieVieja }])
  });
  if (r2.getResponseCode() >= 300) return { error: 'error dando de alta la nueva: ' + r2.getContentText().slice(0, 200) };

  // 4) WhatsApp de reemplazo
  let avisado = false, aviso = null;
  try {
    const unidadVendida = (vieja.unidad || '') + (vieja.color ? ' ' + vieja.color : '');
    const unidadNuevaTxt = unidadNueva + (colorNueva ? ' ' + colorNueva : '');
    const resp = UrlFetchApp.fetch('https://wjfglsafgaltusmbnccl.supabase.co/functions/v1/notify-exposicion-reemplazo', {
      method: 'post', muteHttpExceptions: true,
      headers: { 'Content-Type': 'application/json', 'x-stock-secret': EXPO_NOTIF_SECRET },
      payload: JSON.stringify({ salon: vieja.salon, unidadVendida: unidadVendida, unidadNueva: unidadNuevaTxt, serieNueva: serieNueva })
    });
    aviso = JSON.parse(resp.getContentText() || '{}');
    avisado = (aviso.enviados || 0) > 0;
  } catch (e) { aviso = String(e); }

  return { ok: true, serieVieja: serieVieja, serieNueva: serieNueva, salon: vieja.salon, avisado: avisado, aviso: aviso };
}

// Cambios manuales de exposición desde el portal (pedido de Fer 27-11-2026: "poder
// decidir todo en el portal"). Sin WhatsApp: el aviso de venta lo sigue mandando el
// cron del portal (cada 15 min) y el de reemplazo, "Reponer".
//   op=agregar  serie, salon, unidad, color  → alta (falla si ya está activa en algún salón)
//   op=sacar    serie                         → baja (activa=false), sin reemplazo
//   op=mover    serie, salon                  → cambia el salón de la fila activa
// No deja agregar una unidad vendida en Oversoft: el cron la tomaría como venta
// nueva y mandaría el WhatsApp de "vendido" + los recordatorios de reposición.
const EXPO_SALONES = ['ENTRE RIOS', 'INDEPENDENCIA'];
function cambioExposicion(params) {
  const op    = String(params.op || '').trim();
  const serie = String(params.serie || '').trim().toUpperCase();
  const salon = String(params.salon || '').trim().toUpperCase();
  if (!serie) return { error: 'falta la serie' };
  if ((op === 'agregar' || op === 'mover') && EXPO_SALONES.indexOf(salon) === -1) return { error: 'salón inválido: ' + salon };

  const svc = PropertiesService.getScriptProperties().getProperty('SUPA_SERVICE');
  if (!svc) return { error: 'SUPA_SERVICE no configurado' };
  const hW = { apikey: svc, Authorization: 'Bearer ' + svc, 'Content-Type': 'application/json', Prefer: 'return=representation' };
  const activa = _supaGet('/exposicion_unidades?select=serie,salon&serie=eq.' + encodeURIComponent(serie) + '&activa=eq.true&limit=1');
  const filtro = SUPA_URL + '/exposicion_unidades?serie=eq.' + encodeURIComponent(serie) + '&activa=eq.true';

  if (op === 'agregar') {
    if (activa && activa.length) return { error: serie + ' ya está en exposición en ' + activa[0].salon };
    const ov = JSON.parse(UrlFetchApp.fetch(OVERSOFT_URL + '/unidades?select=serie,asignada,preventa,entregada&serie=eq.' + encodeURIComponent(serie),
      { headers: { apikey: OVERSOFT_KEY, Authorization: 'Bearer ' + OVERSOFT_KEY }, muteHttpExceptions: true }).getContentText() || '[]');
    if (!Array.isArray(ov) || !ov.length) return { error: 'la serie ' + serie + ' no existe en Oversoft' };
    const u = ov[0];
    if (u.entregada || u.asignada || String(u.preventa || '').trim()) return { error: serie + ' está vendida en Oversoft (' + (String(u.preventa || '').trim() || 'asignada') + '): no se agrega a exposición' };
    const r = UrlFetchApp.fetch(SUPA_URL + '/exposicion_unidades', { method: 'post', headers: hW, muteHttpExceptions: true,
      payload: JSON.stringify([{ serie: serie, salon: salon, unidad: String(params.unidad || '').trim(), color: String(params.color || '').trim(), vendida: false, avisada_venta: false, activa: true }]) });
    if (r.getResponseCode() >= 300) return { error: 'error al agregar: ' + r.getContentText().slice(0, 200) };
    return { ok: true, op: op, serie: serie, salon: salon };
  }
  if (!activa || !activa.length) return { error: serie + ' no está activa en exposición' };
  if (op === 'sacar') {
    const r = UrlFetchApp.fetch(filtro, { method: 'patch', headers: hW, muteHttpExceptions: true, payload: JSON.stringify({ activa: false }) });
    if (r.getResponseCode() >= 300) return { error: 'error al sacar: ' + r.getContentText().slice(0, 200) };
    return { ok: true, op: op, serie: serie, salon: activa[0].salon };
  }
  if (op === 'mover') {
    if (activa[0].salon === salon) return { ok: true, op: op, serie: serie, salon: salon, sinCambio: true };
    const r = UrlFetchApp.fetch(filtro, { method: 'patch', headers: hW, muteHttpExceptions: true, payload: JSON.stringify({ salon: salon }) });
    if (r.getResponseCode() >= 300) return { error: 'error al mover: ' + r.getContentText().slice(0, 200) };
    return { ok: true, op: op, serie: serie, desde: activa[0].salon, salon: salon };
  }
  return { error: 'op desconocida: ' + op };
}

// Lectura cruda de una pestaña de la planilla MADRE (1Kvu...). La espejo tiene
// acceso de lectura a la madre (por los IMPORTRANGE), así que openById funciona
// corriendo "as Me". Sirve para auditar/migrar pestañas que no están espejadas
// (ej. "cc", "Actual BT"). Uso: ?tipo=madre&sheet=cc[&max=200]
const MADRE_ID = '1KvuRZzHuVpWSppZqT8xDf8WSrplR-vYzeY0gQPftlpQ';
// Whitelist: SOLO pestañas de incentivos/BT. El token va en el frontend público,
// así que NO exponemos haberes, clientes, financiaciones, etc.
const MADRE_SHEETS_OK = [
  'cc', 'Actual BT', 'BT anteriores', 'Mayo 2026 BT', 'Abril 2026 BT', 'Marzo 26 BT',
  'Febrero 26 BT', 'Enero 26 BT', 'Enero 2026 BT', 'Resumen Competencia 2',
  'chequeo incentivos', 'cupos', 'listas de precios', 'aumentos vw',
];
// Espejo de los precios calculados en "Actual BT" de la madre. Devuelve, por
// modelo, el precio de oferta (AH) y la ganancia (AO) tal cual los calcula Fer,
// más TODO el desglose para la solapa "Baratito": dto vw, stock, vendidos,
// prom gcia, incentivos, costos (IIBB/comisión/cheque) y los insumos del
// SIMULADOR de dto TG. NO recalcula la salida (la espejo no puede diferir);
// los costos/simulador se derivan replicando las fórmulas exactas del Sheet
// (verificadas: reproducen AO al peso). Cols 0-based de "Actual BT":
//   B=1 modelo · C=2 lista · D=3 dtoTG · E=4 dto vw · F=5 stock ini · G=6 vendidos
//   H=7 stock · M=12 vendidos 60d · N=13 prom gcia · U=20 cc90 · V=21 cc_c/iva
//   X=23 cupo · Y=24 táctico · Z=25 whosale · AA=26 adic1 · AB=27 adic2
//   AC=28 "otros" (ratio de incentivos s/lista, lo usa AM) · AL=37 costoRep
//   AH=33 precioOferta(con fyf) · AM=38 gcia s/lista · AN=39 gcia neta $ · AO=40 gcia/lista
//
// Fórmulas del Sheet (ventaNeta = lista*(1-dtoTG)):
//   AH = ventaNeta + FYF(1.300.000 desde 02-10-2026; antes 1.110.000)
//   AM = (ventaNeta - costoRep + cc90Iva + otros*lista) / lista
//   AN = AM*lista - 0,0135*(ventaNeta/1,21) - 0,014*(ventaNeta/1,21)   (cheque = 0 desde 09-09-2026)
//   AO = AN / lista        (IIBB 1,35% y comisión 1,40% sobre neto de IVA)
const PRECIOS_FYF      = FYF_NUEVO; // flete y formularios VIGENTE (1.300.000 desde 02-10-2026), sumado en AH
const PRECIOS_IIBB     = 0.0135;    // 1,35% sobre ventaNeta/1,21
const PRECIOS_COMISION = 0.014;     // 1,40% sobre ventaNeta/1,21
// 0 desde el 09-09-2026. Era una PRECAUCION: se le cargaba 0,6% a TODAS las ventas
// contemplando que algunas se iban a cobrar por transferencia. Ahora ese costo se
// calcula donde de verdad ocurre — la consulta de precio pregunta que monto va por
// transferencia y le aplica la alicuota real del mes (0,6% de entrada + 0,6% de
// salida + SIRCREB, tabla costos_financieros_mes). Dejarlo aca ademas lo contaba
// dos veces. Se deja la constante en 0 y no se borra el termino: si algun dia hay
// que volver, es cambiar este numero. OJO: tiene que coincidir con el CHEQUE de
// PreciosClient.tsx y AnalisisModelo.tsx del portal de precios.
const PRECIOS_CHEQUE   = 0;         // sin costo fijo de cheque: ver comentario arriba
function getPreciosActualBT() {
  const ss = SpreadsheetApp.openById(MADRE_ID);
  const sh = ss.getSheetByName('Actual BT');
  if (!sh) return { error: 'no existe "Actual BT"' };
  const lastRow = sh.getLastRow();
  if (lastRow < 3) return { modelos: [] };
  const v = sh.getRange(1, 1, lastRow, 41).getValues();   // hasta col AO
  const n = x => Number(x) || 0;

  // Ventas por mes por modelo (para el selector "ventas últimos N meses" del front).
  // Cuenta las ventas (mismo criterio canónico × mesKey) pero desde OVERSOFT+BT
  // (getVentasV2: mes actual por fórmula + meses cerrados congelados), NO del Sheet.
  const ventasModeloMes = {};
  try {
    const vt = getVentasV2();
    for (const venta of (vt.ventas || [])) {
      const k = _normModeloKey(venta.modelo);
      if (!k || !venta.mesKey) continue;
      if (!ventasModeloMes[k]) ventasModeloMes[k] = {};
      ventasModeloMes[k][venta.mesKey] = (ventasModeloMes[k][venta.mesKey] || 0) + 1;
    }
  } catch (e) { /* si falla ventas, seguimos sin el desglose mensual */ }

  const out = [];
  for (let r = 2; r < v.length; r++) {           // datos desde fila 3
    const modelo = String(v[r][1] || '').trim();
    if (!/^VW\s/i.test(modelo)) continue;        // solo modelos VW (descarta filas basura)
    const lista = n(v[r][2]);
    if (lista <= 0) continue;
    const dtoTG    = n(v[r][3]);
    const costoRep = n(v[r][37]);
    const cc90Iva  = n(v[r][21]);
    const otros    = n(v[r][28]);                // AC — ratio de incentivos s/lista
    const ventaNeta = lista * (1 - dtoTG);
    // Costos que descuenta AN (en $), para mostrarlos desglosados
    const iibb     = PRECIOS_IIBB    * (ventaNeta / 1.21);
    const comision = PRECIOS_COMISION * (ventaNeta / 1.21);
    const cheque   = PRECIOS_CHEQUE  * ventaNeta;
    out.push({
      modelo:        modelo,
      lista:         lista,
      dtoTG:         dtoTG,                       // % (ej 0.33)
      dtoVw:         n(v[r][4]),                  // E — descuento VW
      precioOferta:  n(v[r][33]),                // AH — con fyf, lo que pasa Fer
      costoRep:      costoRep,                    // AL
      gananciaPct:   n(v[r][40]),                // AO — gcia / precio de lista
      gananciaPesos: n(v[r][39]),                // AN
      stock:         n(v[r][7]),                 // H — stock actual
      stockInicial:  n(v[r][5]),                 // F
      vendidos:      n(v[r][6]),                 // G — vendidos (ventana del mes)
      vendidos60:    n(v[r][12]),                // M — vendidos 60 días
      promGcia:      n(v[r][13]),                // N — prom gcia/lista por venta (ratio real PVs)
      costos: {                                  // lo que descuenta AN (gcia neta)
        iibb:     iibb,
        comision: comision,
        cheque:   cheque,
        fyf:      PRECIOS_FYF,
      },
      incentivos: {
        cc90:       n(v[r][20]),
        cc90Iva:    cc90Iva,
        tactico:    n(v[r][24]),
        whosale:    n(v[r][25]),
        adicional1: n(v[r][26]),
        adicional2: n(v[r][27]),
        cupo:       n(v[r][23]),
      },
      // Ventas por mes (dict 'yyyy-mm' → cantidad) para el selector de N meses.
      ventasPorMes: ventasModeloMes[_normModeloKey(modelo)] || {},
      // Insumos del simulador de dto TG (constantes al variar el dto):
      sim: { lista: lista, costoRep: costoRep, cc90Iva: cc90Iva, otros: otros },
    });
  }
  return {
    modelos: out, total: out.length, fuente: 'Actual BT (madre)',
    constantes: { fyf: PRECIOS_FYF, iibb: PRECIOS_IIBB, comision: PRECIOS_COMISION, cheque: PRECIOS_CHEQUE, iva: 1.21 },
    updatedAt: new Date().toISOString(),
  };
}

// =======================================================================
// MOTOR TGA — precio/ganancia calculados desde Supabase (NO la planilla)
// =======================================================================
// Misma salida que getPreciosActualBT pero computando todo desde las tablas
// propias en Supabase (base wjfgl): precios_lista + catalogo_modelos +
// incentivos + dto_tg, y el stock real desde Oversoft. Fórmulas verificadas:
// reproducen el "Actual BT" al peso (47/47). La anon key es de SOLO LECTURA
// (RLS read-only en esas 4 tablas), así el endpoint público no puede escribir.
const SUPA_URL  = 'https://wjfglsafgaltusmbnccl.supabase.co/rest/v1';
const SUPA_ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6IndqZmdsc2FmZ2FsdHVzbWJuY2NsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzM0MzM2OTksImV4cCI6MjA4OTAwOTY5OX0.OOwgyKDNQsbBaGDaL0OhJfc8eOsCClvvAPW0VFBKrOA';
// Server-side usamos el service_role (Script Property SUPA_SERVICE) para poder
// cerrar el acceso anon (RLS) a las tablas financieras. Fallback a anon si falta.
var SUPA_KEY = PropertiesService.getScriptProperties().getProperty('SUPA_SERVICE') || SUPA_ANON;

function _supaGet(path) {
  const res = UrlFetchApp.fetch(SUPA_URL + path, {
    headers: { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY },
    muteHttpExceptions: true });
  const code = res.getResponseCode();
  if (code < 200 || code >= 300) throw new Error('supa ' + code + ': ' + res.getContentText().slice(0, 160));
  return JSON.parse(res.getContentText());
}

// Igual que _supaGet pero pagina de a 1000: PostgREST corta en 1000 filas SIN avisar.
// Pasó el 3-nov-2026: `incentivos` llegó a 1016 filas con noviembre y el motor perdió
// 16 al azar (la Tera Comfort quedó sin adicional, la Tera Trend sin wholesale...).
// Ordena por id para que las páginas no se pisen.
function _supaGetAll(path) {
  const out = [];
  const sep = path.indexOf('?') >= 0 ? '&' : '?';
  for (let desde = 0; desde < 100000; desde += 1000) {
    const p = _supaGet(path + sep + 'order=id&limit=1000&offset=' + desde);
    for (const r of p) out.push(r);
    if (p.length < 1000) break;
  }
  return out;
}

// Normaliza un nombre de modelo para matchear la descripción de Oversoft contra
// el catálogo (saca VW/Nuevo, MY, generación, packs; bi-tono→bitono).
function _ntrim(s) {
  s = String(s || '').toLowerCase();
  s = s.replace(/bi[\s-]*tono/g, 'bitono');
  s = s.replace(/\b(vw|nuevo)\b/g, '');
  s = s.replace(/\bmtg([123])\b/g, 'mt');   // Oversoft a veces pega la generación al cambio: "MTG3" = "MT G3"
  // "my26" y también "my 26" (con espacio, ej "Amarok ... MY 25"): el
  // model-year no distingue producto — afuera
  s = s.replace(/\bmy\s*2[0-9]\b/g, '').replace(/\b20[0-9][0-9]\b/g, '').replace(/\bg[123]\b/g, '');
  // OJO: NO borrar pack/safe/i/ii — "Tera Trend MSI MT" y "... + Pack Safe I"
  // son productos DISTINTOS (precio/dto distintos) y Oversoft describe sin pack.
  // "se" sí se borra: los nombres "SE G2" de Amarok son el mismo producto.
  s = s.replace(/\bph[ag]\b/g, '').replace(/\bpl[a-z]\b/g, '').replace(/\b(se|cd|l)\b/g, '');  // PLJ/PLK/PLM = opcionales de Oversoft (nov-26)
  return s.replace(/[^a-z0-9]/g, '');
}

// _ntrim para descripciones que NO vienen de Oversoft (compras/reparto): pueden
// traer el model-year con 4 dígitos pegado al final ("... V6 AT 4x4 G2 MY2026"),
// que _ntrim no saca porque no hay borde de palabra entre "my" y "2026".
function _ntrimDesc(d) { return _ntrim(String(d || '').replace(/\s+MY\s*\d{2,4}\s*$/i, '')); }

// Descripción real por CHASIS (puente contra wjfgl). Se usa cuando el código de
// compra NO alcanza para nombrar la unidad: model-year tan nuevo que Oversoft
// todavía no lo describió Y código base ambiguo — CH24K3 = Nivus Highline/Outfit,
// AGDD8A = Amarok Extreme/Hero/Black Style, DF14D3 = Tera High/Outfit, etc. Sin
// esto la unidad cae en sinCatalogo (no la ve NADIE: ni el stock, ni ofertas, ni
// baratito) o —peor— se cuelga del trim equivocado.
// Fuentes: la carga de compras de Valeria (compras_vw.modelo_valeria, sale de la
// factura de VW) y el reparto (reparto_vw.descripcion). Key = serie (últimos 8).
// Polo Track MY27: VW confirmo (29-12-2026) que TODAS traen el paquete PNT, pero la
// factura y Oversoft las describen pelada ("BZ31T4 MY27" -> "Polo Track MSI MT").
// Desde MY27 no existe la pelada: se cuelgan de la fila "+ PNT" del catalogo.
function _ncFix(cod, nc, catByNorm) {
  const nom = nc && typeof nc === 'object' ? nc.nombre_corto : nc;
  if (nom === 'Polo Track MSI MT' && /^BZ31T4\b.*\bMY(20)?(2[7-9]|[3-9]\d)\b/i.test(String(cod || '').trim())) {
    return catByNorm[_ntrim('Polo Track MSI MT + PNT')] || nc;
  }
  return nc;
}

function _descPorChasis() {
  const out = {};
  try {
    (_repartoRead('/reparto_vw?select=vin,descripcion&limit=5000') || []).forEach(function (r) {
      const s = String(r.vin || '').trim().toUpperCase().slice(-8);
      if (s && r.descripcion) out[s] = String(r.descripcion);
    });
  } catch (e) {}
  try {
    // Compras pisa a reparto: es lo facturado, no lo prometido.
    (_supaGet('/compras_vw?select=serie,modelo_valeria&limit=5000') || []).forEach(function (r) {
      const s = String(r.serie || '').trim().toUpperCase();
      if (s && r.modelo_valeria) out[s] = String(r.modelo_valeria);
    });
  } catch (e) {}
  return out;
}

// Stock Y VENTAS por TRIM EXACTO desde Oversoft (todo genuino, sin la planilla).
// Clave: los 6 dígitos del código NO distinguen High/Outfit, Highline/Bitono,
// Extreme/Hero/Black Style (comparten código, distinto precio). La descripción
// de Oversoft (por código COMPLETO, ej "CH24K3 PAR MY26" → Nivus Outfit) sí los
// distingue → contamos por descripción y matcheamos al catálogo por nombre.
//   STOCK  = disponible para vender: físico libre + a recibir, SIN PV, SIN asignar.
//   VENTAS = preventas por FECHA de creación, no anuladas, 0km (tipopv 'O', sin
//            usados). Verificado: coincide al palo con la hoja PVs.
// Devuelve { stockPorTrim:{nc:n}, stockTotal, ventasPorTrim:{nc:{mes:n}},
//            ventasDet:{nc:[{mes,monto,iva}]} (para gcia real por venta),
//            sinCatalogo:[{desc,stock,ventas}] } (lo que no matcheó el catálogo).
function _oversoftMotorData(catByNorm, catByBaseUnico) {
  const h = { headers: { apikey: OVERSOFT_KEY, Authorization: 'Bearer ' + OVERSOFT_KEY }, muteHttpExceptions: true };
  // 1) descripción por código completo (paginado)
  const desc = {};
  let off = 0;
  for (let i = 0; i < 12; i++) {
    const res = UrlFetchApp.fetch(OVERSOFT_URL + '/modelos?select=codigodecompra,descripcionoperativa&order=modeloid&limit=1000&offset=' + off, h);
    if (res.getResponseCode() >= 300) break;
    const ch = JSON.parse(res.getContentText());
    for (const m of ch) if (m.codigodecompra) desc[String(m.codigodecompra).trim()] = m.descripcionoperativa;
    if (ch.length < 1000) break;
    off += 1000;
  }
  // Cadena para nombrar una unidad:
  //  1º descripción operativa de Oversoft por código completo (distingue los
  //     trims que comparten código: "CH24K3 PAR MY26" → Nivus Outfit).
  //  2º si el MY es tan nuevo que Oversoft todavía no lo describió, la
  //     descripción REAL de ese chasis (factura de VW / reparto). Es lo único que
  //     desambigua los códigos base compartidos (Highline/Outfit, Extreme/Hero…).
  //  3º código base ("5URTT4 MY27" → "5URTT4"), SOLO si identifica UN producto
  //     del catálogo. Si el base es ambiguo y no hubo chasis → sinCatalogo (nunca
  //     adivinar: colgarla del trim equivocado le cambia el precio al vendedor).
  const descChasis = _descPorChasis();
  const ncDe = (codFull, serie) => {
    const cod = String(codFull || '').trim();
    const d = desc[cod];
    const porDesc = d ? (catByNorm[_ntrim(d)] || null) : null;
    if (porDesc) return _ncFix(cod, porDesc, catByNorm);
    const dc = serie ? descChasis[String(serie).trim().toUpperCase()] : null;
    const porChasis = dc ? (catByNorm[_ntrimDesc(dc)] || null) : null;
    if (porChasis) return porChasis;
    return (catByBaseUnico && catByBaseUnico[_baseCod(cod)]) || null;
  };
  // Registro de lo que NO matchea, para que el front pueda mostrar cuáles son.
  const sinCat = {};
  const anotarSinCat = (codFull, campo) => {
    const d = desc[String(codFull || '').trim()] || ('código ' + String(codFull || '?').trim());
    if (!sinCat[d]) sinCat[d] = { desc: d, stock: 0, ventas: 0 };
    sinCat[d][campo]++;
  };

  // 2) STOCK (con color: tabla colores = colorid → descripción)
  const colorDe = {};
  try {
    const resC = UrlFetchApp.fetch(OVERSOFT_URL + '/colores?select=colorid,descripcion&limit=2000', h);
    if (resC.getResponseCode() < 300) for (const c of JSON.parse(resC.getContentText())) colorDe[String(c.colorid)] = String(c.descripcion || '').trim();
  } catch (e) {}
  const res2 = UrlFetchApp.fetch(OVERSOFT_URL + '/unidades?select=modelo,color,serie,fechaderecepcion&entregada=eq.false&asignada=eq.false&preventa=eq.&limit=3000', h);
  const us = (res2.getResponseCode() < 300) ? JSON.parse(res2.getContentText()) : [];
  const stockPorTrim = {}; const stockColorPorTrim = {}; const chasisPorTrim = {}; let stockTotal = 0;
  for (const u of us) {
    stockTotal++;
    const nc = ncDe(u.modelo, u.serie);
    if (!nc) { anotarSinCat(u.modelo, 'stock'); continue; }
    stockPorTrim[nc] = (stockPorTrim[nc] || 0) + 1;
    const col = colorDe[String(u.color)] || ('color ' + u.color);
    if (!stockColorPorTrim[nc]) stockColorPorTrim[nc] = {};
    stockColorPorTrim[nc][col] = (stockColorPorTrim[nc][col] || 0) + 1;
    // Detalle por chasis (para mostrar antiguedad en el Reparto): serie + color +
    // fecha de recepcion (cuando entro al stock fisico; null = todavia a recibir).
    if (!chasisPorTrim[nc]) chasisPorTrim[nc] = [];
    chasisPorTrim[nc].push({ serie: String(u.serie || '').trim(), color: col, fechaRecepcion: u.fechaderecepcion ? String(u.fechaderecepcion).slice(0, 10) : null });
  }

  // 3) VENTAS (preventas no anuladas, 0km, por fecha) — últimos ~6 meses
  const hoy = new Date();
  const d6 = new Date(hoy.getFullYear(), hoy.getMonth() - 5, 1);
  const desdeStr = d6.getFullYear() + '-' + String(d6.getMonth() + 1).padStart(2, '0') + '-01';
  const res3 = UrlFetchApp.fetch(OVERSOFT_URL + '/preventas?select=numero,modelo,fecha,precioventa,tasadeivaid,unidadid,comentario,comentarioaux&anulada=not.is.true&tipopv=eq.O&fecha=gte.' + desdeStr + '&limit=5000', h);
  const pvs = (res3.getResponseCode() < 300) ? JSON.parse(res3.getContentText()) : [];
  // Color de las unidades vendidas: ya NO están en el stock (entregada/asignada),
  // así que su color se resuelve aparte (unidadid → color), en lotes de 100.
  const colorDeUid = {};
  const serieDeUid = {};   // para nombrar por chasis las vendidas con código MY nuevo
  const uidSet = {};
  for (const pv of pvs) if (pv.unidadid) uidSet[pv.unidadid] = true;
  const uids = Object.keys(uidSet);
  for (let i = 0; i < uids.length; i += 100) {
    try {
      const resU = UrlFetchApp.fetch(OVERSOFT_URL + '/unidades?select=unidadid,color,serie&unidadid=in.(' + uids.slice(i, i + 100).join(',') + ')', h);
      if (resU.getResponseCode() < 300) for (const u of JSON.parse(resU.getContentText())) {
        colorDeUid[u.unidadid] = colorDe[String(u.color)] || ('color ' + u.color);
        serieDeUid[u.unidadid] = String(u.serie || '').trim();
      }
    } catch (e) {}
  }
  const ventasPorTrim = {};
  const ventasDet = {};   // nc → [{mes, monto, iva}] para la gcia real por venta
  const ventasColorPorTrim = {};   // nc → color → mes → cantidad (rotación por color)
  // nc → [{pv, fecha, serie, color, monto, iva, esAA}] SOLO del mes en curso.
  // Es el desglose de la columna "Vend. mes" del Reparto: qué PV es cada una,
  // de qué color y (ya en getBaratitoMotor) con cuánta ganancia se vendió.
  // Se arma acá y no desde ventasDet porque ventasDet descarta las de monto 0
  // (PVs todavía sin precio cargado) y el desglose tiene que dar el MISMO
  // número que la columna, que las cuenta.
  const ventasMesPorTrim = {};
  const _mesEnCurso = _yyyyMm(new Date());
  for (const pv of pvs) {
    const nc = ncDe(pv.modelo, pv.unidadid ? serieDeUid[pv.unidadid] : null);
    if (!nc) { anotarSinCat(pv.modelo, 'ventas'); continue; }
    if (!pv.fecha) continue;
    const mk = String(pv.fecha).slice(0, 7);
    if (!ventasPorTrim[nc]) ventasPorTrim[nc] = {};
    ventasPorTrim[nc][mk] = (ventasPorTrim[nc][mk] || 0) + 1;
    const colNom = pv.unidadid ? (colorDeUid[pv.unidadid] || '(sin color)') : '(sin color)';
    if (!ventasColorPorTrim[nc]) ventasColorPorTrim[nc] = {};
    if (!ventasColorPorTrim[nc][colNom]) ventasColorPorTrim[nc][colNom] = {};
    ventasColorPorTrim[nc][colNom][mk] = (ventasColorPorTrim[nc][colNom][mk] || 0) + 1;
    const monto = Number(pv.precioventa) || 0;
    // Autoahorro (/8 con G-O en el comentario): NO cobra condiciones comerciales.
    // Mismo criterio que getVentasV2; sin esto el prom. gcia real del motor
    // valuaba las ventas AA con incentivos que no se cobran (las inflaba).
    const _comAA = String(pv.comentario || '') + ' ' + String(pv.comentarioaux || '');
    const esAA = String(pv.numero || '').split('/').pop().trim() === '8'
      && (/\bG\s*-?\s*O\b/i.test(_comAA) || /grupo\s*y\s*orden/i.test(_comAA));
    // IVA por tasadeivaid de Oversoft: 3 = 10,5% (pickups), resto 21%.
    const ivaFr = (Number(pv.tasadeivaid) === 3 ? 0.105 : 0.21);
    if (monto > 0) {
      if (!ventasDet[nc]) ventasDet[nc] = [];
      ventasDet[nc].push({ mes: mk, monto: monto, iva: ivaFr, esAA: esAA });
    }
    if (mk === _mesEnCurso) {
      if (!ventasMesPorTrim[nc]) ventasMesPorTrim[nc] = [];
      ventasMesPorTrim[nc].push({
        pv: String(pv.numero || '').trim(),
        fecha: String(pv.fecha).slice(0, 10),
        serie: pv.unidadid ? (serieDeUid[pv.unidadid] || '') : '',
        color: colNom, monto: monto, iva: ivaFr, esAA: esAA,
      });
    }
  }
  Object.keys(ventasMesPorTrim).forEach(function (k) {
    ventasMesPorTrim[k].sort(function (a, b) { return String(a.fecha).localeCompare(String(b.fecha)); });
  });
  // 4) ROTACIÓN REAL: días que tardó en venderse cada unidad que estuvo en stock
  let diasVentaPorTrim = {};
  try { diasVentaPorTrim = _diasEnVenta(ncDe, colorDe, h); } catch (e) {}

  return { stockPorTrim: stockPorTrim, stockColorPorTrim: stockColorPorTrim, stockTotal: stockTotal,
           chasisPorTrim: chasisPorTrim,
           ventasPorTrim: ventasPorTrim, ventasDet: ventasDet, ventasColorPorTrim: ventasColorPorTrim,
           ventasMesPorTrim: ventasMesPorTrim,
           diasVentaPorTrim: diasVentaPorTrim,
           sinCatalogo: Object.values(sinCat) };
}

// =======================================================================
// ROTACIÓN REAL — "¿cuántos días tarda en venderse este modelo/color desde
// que está disponible?". Por unidad: fechaasignacion (quedó comprometida a un
// cliente) − fechadepedido (cuando entró al SISTEMA y el vendedor la ve
// disponible en Oversoft — el mismo campo que usa la antigüedad ⏳; fallback
// fechaderecepcion si no hay pedido). TODAS las vendidas cuentan: la que se
// vendió apenas entró (o antes de llegar física) entra con 0 días — no es
// venta "contra pedido", es que se vendió al toque, y eso ES rotación rápida.
// Ventana = fechaasignacion en los ÚLTIMOS 12 MESES completos (más larga que
// los 4 meses de "meses de stock" a propósito: acá se busca muestra histórica
// y allá la mirada cortoplacista del ritmo actual). A diferencia de "meses de
// stock", esta métrica responde incluso para modelos/colores que hoy no hay:
// mide la velocidad real cuando los hubo.
// Además, para que el promedio de lo vendido no engañe (es optimista por
// construcción: lo que nunca se vende no entra), se marca el STOCK LENTO: las
// unidades HOY en stock que llevan MÁS días disponibles que el promedio de
// rotación del modelo → lentoN (cuántas) + lentoMax (la más vieja, en días).
// =======================================================================
function _diasEnVenta(ncDe, colorDe, h) {
  const hoy = new Date();
  const fin = new Date(hoy.getFullYear(), hoy.getMonth(), 1);       // 1° del mes actual (excluido)
  const ini = new Date(hoy.getFullYear(), hoy.getMonth() - 12, 1);  // 1° de 12 meses atrás
  const iso = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-01';
  const dias0 = (desde, hasta) => Math.max(0, Math.round((hasta - new Date(String(desde).slice(0, 10))) / 86400000));
  const res = UrlFetchApp.fetch(OVERSOFT_URL + '/unidades?select=modelo,color,serie,fechadepedido,fechaderecepcion,fechaasignacion&fechaasignacion=gte.' + iso(ini) + '&fechaasignacion=lt.' + iso(fin) + '&limit=5000', h);
  const us = (res.getResponseCode() < 300) ? JSON.parse(res.getContentText()) : [];
  const acc = {};   // nc → { sum, n, colores: { col → {sum,n} } }
  for (const u of us) {
    const nc = ncDe(u.modelo, u.serie);
    if (!nc) continue;
    const desde = u.fechadepedido || u.fechaderecepcion;
    if (!desde || !u.fechaasignacion) continue;   // sin fecha de alta: no se puede medir
    // clamp a 0: asignada antes de entrar al sistema = se vendió al instante
    const dias = dias0(desde, new Date(String(u.fechaasignacion).slice(0, 10)));
    const col = colorDe[String(u.color)] || ('color ' + u.color);
    if (!acc[nc]) acc[nc] = { sum: 0, n: 0, colores: {} };
    const t = acc[nc];
    if (!t.colores[col]) t.colores[col] = { sum: 0, n: 0 };
    t.sum += dias; t.n++;
    t.colores[col].sum += dias; t.colores[col].n++;
  }
  const out = {};
  Object.keys(acc).forEach((nc) => {
    const t = acc[nc];
    const cols = {};
    Object.keys(t.colores).forEach((c) => {
      const x = t.colores[c];
      cols[c] = { diasProm: Math.round(x.sum / x.n), n: x.n };
    });
    out[nc] = { diasProm: Math.round(t.sum / t.n), n: t.n, colores: cols };
  });

  // STOCK LENTO: unidades disponibles hoy con más días que el promedio del
  // modelo (o del color, si ese color tiene promedio propio).
  try {
    const resS = UrlFetchApp.fetch(OVERSOFT_URL + '/unidades?select=modelo,color,fechadepedido,fechaderecepcion&entregada=eq.false&asignada=eq.false&preventa=eq.&limit=3000', h);
    const stk = (resS.getResponseCode() < 300) ? JSON.parse(resS.getContentText()) : [];
    for (const u of stk) {
      const nc = ncDe(u.modelo);
      if (!nc || !out[nc]) continue;               // sin rotación medida: no hay referencia
      const desde = u.fechadepedido || u.fechaderecepcion;
      if (!desde) continue;
      const edad = dias0(desde, hoy);
      const col = colorDe[String(u.color)] || ('color ' + u.color);
      const t = out[nc];
      if (edad > t.diasProm) {
        t.lentoN = (t.lentoN || 0) + 1;
        t.lentoMax = Math.max(t.lentoMax || 0, edad);
      }
      const tc = t.colores[col];
      if (tc && edad > tc.diasProm) {
        tc.lentoN = (tc.lentoN || 0) + 1;
        tc.lentoMax = Math.max(tc.lentoMax || 0, edad);
      }
    }
  } catch (e) {}
  return out;
}

// Gcia real de UNA venta, % sobre lista — réplica EXACTA de la fórmula de la
// hoja PVs (filas vivas, leída de la madre 2026-06-11), valuada con la BT del
// mes que se le pase. Convenciones de la hoja: neto = bruto·(1−IVA); comisión
// 1,5% (neta si dto>5%, s/precio si no); IIBB = max(1,4% venta neta, 10% dif
// venta vs costo neta). Diferencias documentadas vs la hoja: costo histórico ≈
// costo rep del mes (Oversoft tiene costounidad=0) — solo pesa cuando se vende
// arriba del costo (4/201 casos); accesorios y "ahorro compra" no disponibles.
function _gciaVentaPct(monto, iva, lista, costoRep, ccIva, otros, sinComision, neto) {
  if (!(lista > 0) || !(monto > 0)) return null;
  if (neto === undefined) neto = 1 - iva;             // convención vieja de la hoja (ver _factorNeto)
  const U = costoRep - ccIva - otros;                 // costo rep tomando incentivos
  const dto = 1 - monto / lista;
  // sinComision: venta TG de gerencia confirmada SIN comisión → no se cuenta como costo.
  const com = sinComision ? 0 : ((dto > 0.05) ? (monto / (1 + iva)) * 0.015 : 0.015 * monto);
  const iibb = Math.max(0.014 * monto * neto, 0.1 * (monto - costoRep) * neto);
  const gcia = monto * neto - U * neto - com - iibb;
  return gcia / (lista * neto);
}

// Factor para pasar un importe CON IVA a neto. Lo correcto es ÷(1+IVA) ($1.210.000
// c/IVA = $1.000.000 neto). La hoja PVs usaba ×(1−IVA) (×0,79), que resta IVA de
// más y subestima el margen ~4,4%. Corregido desde septiembre 2026 (22-sep, al
// unificar Baratito con Ventas — misma regla que gestion-next lib/ventas.ts).
const IVA_NETO_DESDE = '2026-09';
function _factorNeto(iva, mes) {
  return mes >= IVA_NETO_DESDE ? 1 / (1 + iva) : 1 - iva;
}
// IVA de la unidad: pickups/comerciales (Amarok, Saveiro) 10,5%, el resto 21%.
function _ivaModelo(txt) {
  return /amarok|saveiro/i.test(String(txt || '')) ? 0.105 : 0.21;
}

// =======================================================================
// ADM DE VENTAS — lo que sale de Oversoft, automático; el resto lo completa
// la administrativa en el portal (tabla adm_ventas en Supabase, key = # PV).
// Espejo moderno de la hoja "adm de ventas" de la madre; alimentará
// Patentamientos cuando esté validado.
// =======================================================================
const ADM_VENTAS_DESDE = '2026-01-01';

// PVs ESPECIALES (excepciones manuales). Una "PV abierta/especial" que por error
// quedó con sufijo /8 (o cualquier caso puntual) pero que NO es Autoahorro. Para
// estas: (1) NO se le toman incentivos en Ventas (el precio está inflado y los
// incentivos lo inflan más), (2) en Adm. ventas tiene categoría propia "ESPECIAL"
// y (3) su mes de patentamiento queda "sin definir" (no entra a ningún mes hasta
// que se defina). Key = PV normalizada (_normPv, ej. "5738/8"). Agregar acá las
// que correspondan (excepción manual, NO regla automática por /8).
const PV_ESPECIALES = { '5738/8': true };
function _esEspecial(numero) { return !!PV_ESPECIALES[_normPv(numero)]; }

// 'PV 08032/1' (Oversoft) → '8032/1' (como la hoja). Misma normalización que
// usa el front de ventas para matchear contra la hoja PVs.
function _normPv(s) {
  s = String(s || '').toUpperCase().replace('PV', '').trim();
  const p = s.split('/');
  return (p[0].replace(/^0+/, '') || '0') + (p[1] ? '/' + p[1] : '');
}

// ---- Cuadro financiero (formas de pago + recibos, desde detcash) ----------
// detcash es el libro mayor por PV: filas origen VTOKM/VTPDA = lo PLANIFICADO
// (importe>0, con vencimiento) y origen RC = los RECIBOS hechos (importe<0, con
// cobranzanro = nro de recibo y fecha = cuándo se cobró). Una PV financia con
// UNA sola entidad (es prendario). Mapeo motivo→financiador verificado 1:1
// contra el texto del recibo en datos 2026.
var FIN_MAP = {
  'FIN0KMBBVA': { grupo: 'VW',    nombre: 'VW Credit' },
  'FIN0KMFG':   { grupo: 'TG',    nombre: 'TG (propio)' },
  'FIN0KM':     { grupo: 'OTROS', nombre: 'Galicia' },
  'FIN0KMNAC':  { grupo: 'OTROS', nombre: 'Banco Nacion' },
  'FIN0KMBIND': { grupo: 'OTROS', nombre: 'BIND' },
  'FINOKMRIO':  { grupo: 'OTROS', nombre: 'Santander' },
  'FIN0KMRIO':  { grupo: 'OTROS', nombre: 'Santander' },
};
function _finInfo(motivo) {
  var m = FIN_MAP[motivo];
  if (m) return m;
  if (/^FIN/.test(String(motivo))) return { grupo: 'OTROS', nombre: String(motivo).replace(/^FIN0?KM/, '') || 'Otro' };
  return null;
}
function _concNombre(motivo) {
  var fi = _finInfo(motivo);
  if (fi) return 'Financia ' + fi.nombre;
  var k = String(motivo || '').replace(/Ñ/g, 'N').toUpperCase().trim();
  var M = { 'SENA': 'Sena', 'SENASIMP': 'Sena', 'REFUESENA': 'Refuerzo sena',
    'CANCOKM': 'Cancela unidad', 'GASTADM': 'Gastos adm.', 'ALTAPLANES': 'Cuota plan' };
  return M[k] || String(motivo || '');
}
// Agrupa las filas detcash de UNA pv por concepto y calcula plan vs cobrado,
// totales, tipo de operación y financiador.
function _cuadroDePv(rows) {
  var g = {}, hasVTPDA = false;
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i], mot = String(r.motivo || '').trim(), imp = Number(r.importe) || 0;
    var origen = String(r.origen || '');
    if (origen === 'VTPDA') hasVTPDA = true;
    if (!g[mot]) g[mot] = { motivo: mot, concepto: _concNombre(mot), plan: 0, cobrado: 0, nc: 0, nd: 0, vto: '', fechaCobro: '', recibos: [] };
    if (origen === 'RC') {
      // recibo / pago real del cliente
      g[mot].cobrado += -imp;
      var nro = String(r.cobranzanro || '').replace(/;/g, ' ').trim().split(/\s+/).pop();
      if (nro) g[mot].recibos.push(nro);
      var f = String(r.fecha || '').slice(0, 10);
      if (f > g[mot].fechaCobro) g[mot].fechaCobro = f;
    } else if (imp < 0) {
      // NOTA DE CRÉDITO (VTGTS neg, o reverso de un cargo): es un haber de la cta
      // cte → anula deuda igual que un pago. Acá vive el caso "cancela unidad
      // corregido por NC".
      g[mot].cobrado += -imp;
      g[mot].nc += -imp;
    } else {
      // cargo planificado (VTOKM/VTPDA) o NOTA DE DÉBITO (VTGTS pos = algo a pagar
      // de más que no se facturó) → suma a la deuda.
      g[mot].plan += imp;
      if (origen === 'VTGTS') g[mot].nd += imp;
      var v = String(r.vencimiento || '').slice(0, 10);
      if (v && (!g[mot].vto || v < g[mot].vto)) g[mot].vto = v;
    }
  }
  var lineas = [];
  for (var k in g) {
    var c = g[k];
    if (Math.abs(c.plan) < 0.01 && Math.abs(c.cobrado) < 0.01) continue;
    c.saldo = Math.round((c.plan - c.cobrado) * 100) / 100;
    lineas.push(c);
  }
  lineas.sort(function (a, b) { return (a.vto || '9999').localeCompare(b.vto || '9999'); });
  var totalPlan = 0, totalCobrado = 0, totalNc = 0, totalNd = 0, finLine = null;
  for (var j = 0; j < lineas.length; j++) {
    totalPlan += lineas[j].plan; totalCobrado += lineas[j].cobrado;
    totalNc += lineas[j].nc; totalNd += lineas[j].nd;
    if (!finLine && _finInfo(lineas[j].motivo)) finLine = lineas[j];
  }
  var tipo = 'CONTADO', financia = '';
  if (finLine) { var fi = _finInfo(finLine.motivo); tipo = 'FINANCIA_' + fi.grupo; financia = fi.nombre; }
  return {
    cuadro: lineas, hasVTPDA: hasVTPDA,
    totalPlan: Math.round(totalPlan * 100) / 100,
    totalCobrado: Math.round(totalCobrado * 100) / 100,
    falta: Math.round((totalPlan - totalCobrado) * 100) / 100,
    totalNc: Math.round(totalNc * 100) / 100,   // total notas de crédito aplicadas
    totalNd: Math.round(totalNd * 100) / 100,   // total notas de débito (cargos extra)
    tipo: tipo, financia: financia,
    creditoCobrado: finLine ? { ok: (finLine.saldo <= 1), fecha: finLine.fechaCobro } : null,
  };
}
// Meses transcurridos desde una fecha ISO hasta hoy (null si fecha inválida).
function _mesesDesde(iso) {
  const s = String(iso || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  return (Date.now() - new Date(s).getTime()) / (86400000 * 30.4);
}
// pagoVW: si está en saldos uso ese dato; si NO está pero la unidad tiene +3
// meses (recepción, o la venta si falta), la doy por paga por antigüedad.
function _pagoVWdeVenta(sld, fechaRecepcion, fechaVenta) {
  if (sld) return { fecha: String(sld.fechaPago || '').trim(), impaga: !!sld.impaga, vence: String(sld.vence || '').trim() };
  const ref = (String(fechaRecepcion || '').slice(0, 10)) || (String(fechaVenta || '').slice(0, 10));
  const meses = _mesesDesde(ref);
  if (meses !== null && meses >= 3) return { fecha: '', impaga: false, vence: '', porAntiguedad: true };
  return null;
}

// Patentamiento EFECTIVO de una carpeta. Oversoft MANDA siempre; el manual de
// la adm solo existe para anticipar lo que Oversoft todavía no deja ver.
//
// El caso: cuando la unidad no llegó físicamente (sin fechaderecepcion),
// Oversoft NO deja cargarle la patente, aunque el auto ya esté patentado de
// verdad ante el registro — pasa seguido en reventas, donde se factura y se
// patenta antes de que la unidad entre. La carpeta quedaba como "pendiente de
// patentar" y no sumaba al objetivo del mes. Con `patentada_manual` la adm
// marca la fecha real y la carpeta cuenta; apenas Oversoft carga la suya,
// gana Oversoft y el manual queda de histórico (`patDifiere` si no coinciden).
function _patEfectiva(u, m) {
  const fOv = u.fechapatentamiento ? String(u.fechapatentamiento).slice(0, 10) : '';
  const dOv = String(u.patente || '').trim();
  if (fOv) {
    const fMan = String((m && m.patentada_manual) || '').slice(0, 10);
    return {
      fecha: fOv, dominio: dOv, origen: 'oversoft',
      // la adm había anticipado OTRA fecha que la que terminó cargando Oversoft
      difiere: !!(fMan && fMan !== fOv), fechaManual: fMan,
    };
  }
  const fMan = String((m && m.patentada_manual) || '').slice(0, 10);
  if (!fMan) return { fecha: '', dominio: dOv, origen: '', difiere: false, fechaManual: '' };
  return {
    fecha: fMan,
    // el dominio manual es opcional: en reventa muchas veces la adm sabe que se
    // patentó pero todavía no tiene la chapa
    dominio: String((m && m.dominio_manual) || '').trim().toUpperCase() || dOv,
    origen: 'adm', difiere: false, fechaManual: fMan,
  };
}

function getAdmVentas() {
  const h = { headers: { apikey: OVERSOFT_KEY, Authorization: 'Bearer ' + OVERSOFT_KEY }, muteHttpExceptions: true };
  const get = (path) => {
    const res = UrlFetchApp.fetch(OVERSOFT_URL + path, h);
    return (res.getResponseCode() < 300) ? JSON.parse(res.getContentText()) : [];
  };

  // 1) ventas 0km (no anuladas) desde ADM_VENTAS_DESDE. Orden por prevtaid
  // desc = orden REAL de creación, lo más nuevo arriba (preventas.fecha viene
  // sin hora; el id secuencial sí refleja fecha+hora de carga).
  const pvs = get('/preventas?select=prevtaid,numero,fecha,cliente,vendedorid,unidadid,usadoid,financiacion_importe,patentacliente,modelo,precioventa,tasadeivaid,comentario,comentarioaux&anulada=not.is.true&tipopv=eq.O&fecha=gte.' + ADM_VENTAS_DESDE + '&order=prevtaid.desc&limit=2000');

  // 2) unidades (serie, chasis, dominio, fecha patentamiento) en lotes
  const uidSet = {};
  for (const p of pvs) if (p.unidadid) uidSet[p.unidadid] = true;
  const uids = Object.keys(uidSet);
  const unis = {};
  for (let i = 0; i < uids.length; i += 100) {
    for (const u of get('/unidades?select=unidadid,serie,vin,motor,certificado,patente,fechapatentamiento,fechaderecepcion,fechaprogramada,horaprogramada,entregada&unidadid=in.(' + uids.slice(i, i + 100).join(',') + ')')) unis[u.unidadid] = u;
  }

  // 3) vendedores y clientes (nombre + localidad, por CUIT)
  const vend = {};
  for (const v of get('/vendedores?select=vendedorid,nombre&limit=2000')) vend[v.vendedorid] = String(v.nombre || '').trim();
  const cuitSet = {};
  for (const p of pvs) { const c = String(p.cliente || '').trim(); if (c) cuitSet[c] = true; }
  const cuits = Object.keys(cuitSet);
  const clis = {};
  for (let i = 0; i < cuits.length; i += 80) {
    const lote = cuits.slice(i, i + 80).map(c => '"' + c + '"').join(',');
    for (const c of get('/clientes?select=cuit_cuil,nombre,localidad&cuit_cuil=in.(' + encodeURIComponent(lote) + ')')) {
      clis[String(c.cuit_cuil).trim()] = c;
    }
  }
  // Fallback por DNI: algunas preventas guardan el cliente como DNI suelto
  // (sin formato CUIT "XX-DDDDDDDD-X") y no matchean arriba. Para esos, busco
  // en clientes por el campo dni. (Si tampoco está, la ficha no existe en Oversoft.)
  const dniPend = cuits.filter(c => !clis[c] && /^\d{6,9}$/.test(c));
  for (let i = 0; i < dniPend.length; i += 80) {
    const lote = dniPend.slice(i, i + 80).map(c => '"' + c + '"').join(',');
    for (const c of get('/clientes?select=dni,nombre,localidad&dni=in.(' + encodeURIComponent(lote) + ')')) {
      const d = String(c.dni || '').trim();
      if (d && !clis[d]) clis[d] = c;
    }
  }
  // Fallback por CODIGO interno de Oversoft: clientes viejos referencian la PV
  // por su 'codigo' (un nº legado, p.ej. 7697619) que no es ni el CUIT ni el DNI.
  // Sin esto la PV queda sin nombre aunque la ficha exista (ej. PV 08035/1).
  const codPend = cuits.filter(c => !clis[c]);
  for (let i = 0; i < codPend.length; i += 80) {
    const lote = codPend.slice(i, i + 80).map(c => '"' + c + '"').join(',');
    for (const c of get('/clientes?select=codigo,nombre,localidad&codigo=in.(' + encodeURIComponent(lote) + ')')) {
      const cod = String(c.codigo || '').trim();
      if (cod && !clis[cod]) clis[cod] = c;
    }
  }

  // 4) descripción de modelo por código completo (igual que el motor)
  const desc = {};
  let off = 0;
  for (let i = 0; i < 12; i++) {
    const ch = get('/modelos?select=codigodecompra,descripcionoperativa&order=modeloid&limit=1000&offset=' + off);
    for (const m of ch) if (m.codigodecompra) desc[String(m.codigodecompra).trim()] = m.descripcionoperativa;
    if (ch.length < 1000) break;
    off += 1000;
  }

  // 5) campos manuales de la administrativa (Supabase)
  const man = {};
  try {
    for (const m of _supaGet('/adm_ventas?select=*')) man[m.preventa] = m;
  } catch (e) {}

  // 6) detcash (formas de pago + recibos) y usados en parte de pago, por nº PV.
  // OJO: la réplica capea respuestas en 1000 filas → lotes chicos (50 PVs).
  const dcByPv = {};
  const usByPv = {};
  const nums = pvs.map(p => p.numero).filter(Boolean);
  for (let i = 0; i < nums.length; i += 50) {
    const lote = nums.slice(i, i + 50).map(n => '"' + n + '"').join(',');
    // VTGTS = notas de la cta cte del cliente (negativo = nota de crédito que
    // anula deuda; positivo = nota de débito = cargo extra a pagar). Sin esto, una
    // deuda ya anulada por NC (ej. CANCOKM corregido) quedaba como falta fantasma.
    const dc = get('/detcash?select=referencia,fecha,vencimiento,importe,motivo,origen,cobranzanro&origen=in.(VTOKM,VTPDA,RC,VTGTS)&referencia=in.(' + encodeURIComponent(lote) + ')&limit=1000');
    for (const r of dc) (dcByPv[r.referencia] = dcByPv[r.referencia] || []).push(r);
    const us = get('/usados?select=preventaorigen,marca,modelo,patente,anio,km,color,vin,combustible,preciodetoma&preventaorigen=in.(' + encodeURIComponent(lote) + ')&limit=1000');
    for (const x of us) (usByPv[x.preventaorigen] = usByPv[x.preventaorigen] || []).push(x);
  }

  // 7) saldos de compras a VW (paga/impaga + fecha de pago) por serie — de saldos-tga
  const saldoBySerie = {};
  try {
    const sc = getSaldosCompras();
    for (const x of (sc.unidades || [])) if (x.serie) saldoBySerie[String(x.serie).trim()] = x;
  } catch (e) {}

  const ventas = pvs.map(p => {
    const u = unis[p.unidadid] || {};
    const cli = clis[String(p.cliente || '').trim()] || {};
    const key = _normPv(p.numero);
    const m = man[key] || {};
    const fin = _cuadroDePv(dcByPv[p.numero] || []);
    const esAA = (String(p.numero).split('/')[1] === '8') || fin.hasVTPDA;
    const especial = _esEspecial(p.numero);   // excepción manual: PV abierta/especial
    const us = (usByPv[p.numero] || [])[0];
    const sld = saldoBySerie[String(u.serie || '').trim()];
    const pat = _patEfectiva(u, m);
    return {
      preventa: key,
      pvId: Number(p.prevtaid) || 0,   // orden de creación (id secuencial Oversoft)
      fechaPv: String(p.fecha || '').slice(0, 10),
      modelo: desc[String(p.modelo || '').trim()] || p.modelo,
      montoFc: Number(p.precioventa) || 0,   // precio de venta facturado al cliente (con IVA) = "monto factura de la unidad"
      cliente: String(cli.nombre || '').trim() || String(p.cliente || ''),
      localidad: String(cli.localidad || '').trim(),
      vendedor: vend[p.vendedorid] || '',
      serie: String(u.serie || '').trim(),
      chasis: String(u.vin || '').trim(),
      motor: String(u.motor || '').trim(),
      certificado: String(u.certificado || '').trim(),
      // Patentamiento EFECTIVO (ver _patEfectiva): Oversoft si lo tiene, si no
      // lo que anticipó la adm a mano. Todo lo que cuenta patentadas mira acá.
      dominio: pat.dominio,
      fechaPatentamiento: pat.fecha,
      patOrigen: pat.origen,                    // 'oversoft' | 'adm' | ''
      patDifiere: pat.difiere,                  // Oversoft cargó otra fecha que la anticipada
      dominioOv: String(u.patente || '').trim(),
      fechaPatentamientoOv: u.fechapatentamiento ? String(u.fechapatentamiento).slice(0, 10) : '',
      // Sin fecha de recepción Oversoft no deja cargar la patente → es el caso
      // donde la grilla habilita la carga manual.
      recibida: !!String(u.fechaderecepcion || '').trim(),
      // Entrega programada y si ya retiró → directo de Oversoft (unidades), no se carga a mano.
      entregaFecha: u.fechaprogramada ? String(u.fechaprogramada).slice(0, 10) : '',
      entregaHora: String(u.horaprogramada || '').slice(0, 5),
      entregada: !!u.entregada,
      usado: (Number(p.usadoid) || 0) > 0,
      montoFinanciado: Number(p.financiacion_importe) || 0,
      patentaCliente: !!p.patentacliente,
      // --- cuadro financiero (detcash) ---
      tipo: especial ? 'ESPECIAL' : (esAA ? 'AA' : fin.tipo),  // ESPECIAL | AA | CONTADO | FINANCIA_VW | FINANCIA_TG | FINANCIA_OTROS
      especial: especial,                     // PV abierta/especial (excepción): categoría propia + mes sin definir
      financia: fin.financia,                  // nombre del financiador (si aplica)
      cuadro: fin.cuadro,                      // líneas: concepto/plan/cobrado/saldo/vto/fechaCobro/recibos
      totalPlan: fin.totalPlan,
      totalCobrado: fin.totalCobrado,
      falta: fin.falta,
      totalNc: fin.totalNc,                    // notas de crédito aplicadas (anulan deuda)
      totalNd: fin.totalNd,                    // notas de débito (cargos extra a pagar)
      creditoCobrado: fin.creditoCobrado,      // {ok, fecha} si hay financiación
      // usadoParte: ficha del usado tomado en parte de pago (de la tabla usados,
      // por preventaorigen = nº PV). La "versión" viene dentro de modelo (Oversoft
      // no la separa). toma = preciodetoma = lo que se le reconoce al cliente.
      usadoParte: us ? {
        marca: String(us.marca || '').trim(), modelo: String(us.modelo || '').trim(),
        patente: String(us.patente || '').trim(), anio: us.anio || '',
        km: Number(us.km) || 0, color: String(us.color || '').trim(),
        vin: String(us.vin || '').trim(), combustible: String(us.combustible || '').trim(),
        toma: Number(us.preciodetoma) || 0,
      } : null,
      // pago de la unidad a VW (de saldos-tga, por serie): fecha + paga/impaga.
      // Si saldos NO la detecta pero la unidad tiene +3 meses (por fecha de
      // recepción, o la venta si falta) → por defecto PAGA (obvio que ya se pagó).
      pagoVW: _pagoVWdeVenta(sld, u.fechaderecepcion, p.fecha),
      comentario: [String(p.comentario || '').trim(), String(p.comentarioaux || '').trim()].filter(Boolean).join('\n'),
      manual: {
        mes_patentamiento:  m.mes_patentamiento || '',
        patenta:            m.patenta || '',
        admin:              m.admin || '',
        tipo_carpeta:       m.tipo_carpeta || '',
        credito_liquidado:  m.credito_liquidado || '',   // SI/NO que pone la adm (cobrado aunque falte el recibo)
        credito_liquidado_ts: m.credito_liquidado_ts || '', // cuándo marcó SI (para la alerta de +72h sin recibo)
        fecha_liquidacion:  m.fecha_liquidacion || '',
        reventa_particular: m.reventa_particular || '',
        fecha_pago_vw:      m.fecha_pago_vw || '',
        // Fecha en que el cliente retiró la documentación (cédula/título).
        // La carga a mano la adm; vacío = todavía no la retiró.
        retiro_doc:         m.retiro_doc || '',
        // Patentamiento anticipado por la adm cuando Oversoft no deja cargarlo
        // (unidad sin recibir). Oversoft le gana apenas tiene la fecha real.
        patentada_manual:   m.patentada_manual || '',
        dominio_manual:     m.dominio_manual || '',
        notas:              m.notas || '',
        // Reemplazo de administrativa: la titular (`admin`) NO se toca; aca va
        // quien tuvo que absorber la carpeta y por que (ej. ausencia).
        admin_apoyo:        m.admin_apoyo || '',
        motivo_apoyo:       m.motivo_apoyo || '',
        // Etapas de la carpeta: { <clave>: { resp, ts, por } }. Sin entrada = la
        // hizo (o la tiene que hacer) la administrativa titular.
        etapas:             m.etapas || null,
        // Pedido de pago prioritario a VW (para que liberen el certificado):
        // lo prende la adm y lo ve tesorería en Compras VW de saldos-tga.
        prioridad_certificado: !!m.prioridad_certificado,
        prioridad_nota:     m.prioridad_nota || '',
        prioridad_ts:       m.prioridad_ts || '',
        prioridad_por:      m.prioridad_por || '',
        prioridad_listo_ts: m.prioridad_listo_ts || '',   // lo sella tesorería (a mano o al pagar)
        prioridad_listo_por: m.prioridad_listo_por || '',
      },
    };
  });
  return { ventas: ventas, total: ventas.length, desde: ADM_VENTAS_DESDE, updatedAt: new Date().toISOString() };
}

// ===================== CONCILIACIÓN DE GASTOS por PV =====================
// Lee el gasto REAL que cargó el sistema: el comprobante ServiciosA/B con la
// MISMA referencia ('PV 0XXXX/1') que el AutomovilesA/B de la venta, y su detalle
// por concepto (comprobantesdetallesgastos). Lo concilia contra:
//  · la tasa de sellado de la provincia (SELLO_INSC, base = arancel ÷ su %),
//  · el quebranto del plan VWFS (portal_campanas) sobre el monto financiado real
//    (detcash, renglón FIN*),
//  · gastos faltantes (informe inhibido $65.000 cuando financian — solo PVs nuevas).
// TODAS las preventas (cualquier sucursal/tipo, antes solo /1). Control vigente desde GASTOS_DESDE.
const GASTOS_DESDE     = '2026-06-01';
const INHIBIDO_DESDE   = '2026-06-19';  // el informe inhibido se exige en PVs nuevas (>= esta fecha)
const INFORME_INHIBIDO = 65000;
const SELLO_TOLERANCIA = 100;  // diferencia de sellado tolerada (redondeos): hasta $100 = OK
// PVs marcadas A MANO como "gastos bonificados / cobrado — no se facturan". El
// vendedor cargo los gastos en la preventa (aparecen "a facturar"), pero por
// excepcion NO se le cobran al cliente (van bonificados) y ya esta resuelto. En
// vez de mostrarlas en ambar "a facturar" con alertas, se pintan en VERDE
// "bonificado" y se silencian las alertas. Key = PV normalizada (_normPv).
// Hermano de CONTABLE_FORZADO_OK / FYF_FORZADO_CERRADO de gestion-next.
const GASTOS_BONIFICADO_OK = { '8728/3': true };
const SELLO_INSC = {
  'CAPITAL FEDERAL': 0.03, 'BUENOS AIRES': 0.025, 'CATAMARCA': 0.01, 'CHACO': 0.01,
  'CHUBUT': 0.02, 'CORDOBA': 0.015, 'CORRIENTES': 0.01, 'ENTRE RIOS': 0.0225,
  'FORMOSA': 0.03, 'JUJUY': 0.02, 'LA PAMPA': 0.03, 'LA RIOJA': 0.0075,
  'MENDOZA': 0.03, 'MISIONES': 0.03, 'NEUQUEN': 0.014, 'RIO NEGRO': 0.02,
  'SALTA': 0.025, 'SAN JUAN': 0, 'SAN LUIS': 0.015, 'SANTA CRUZ': 0.03,
  'SANTA FE': 0.012, 'SANTIAGO DEL ESTERO': 0, 'TIERRA DEL FUEGO': 0.01, 'TUCUMAN': 0,
};
function _gIva(l)  { return (Number(l.montogravado) || 0) * 1.21 + (Number(l.montoexento) || 0); }
function _gNeto(l) { return (Number(l.montogravado) || 0) + (Number(l.montoexento) || 0); }
function _gCod(c)  { const m = String(c || '').match(/^(\d{2})/); return m ? Number(m[1]) : 0; }
function _gRate(c) { const m = String(c || '').match(/([0-9][0-9.,]*)\s*%/); return m ? Number(m[1].replace(',', '.')) / 100 : null; }
// GastoID (gastoxprevta) -> nombre del concepto. Derivado cruzando, en las PVs
// ya facturadas, el importe de gastoxprevta contra el concepto del lado emitido
// (comprobantesdetallesgastos). Los que falten muestran "Gasto #id".
const GASTO_NOMBRES = {
  491: '01- Flete y Logística', 208: '02- Seguro de Transporte',
  450: '03- Gestión Adm. por Logística y Flete', 390: '04- Gtos de Preparación y Entrega',
  224: '05- Formularios 01-12', 452: '06- Gastos financieros',
  472: '07- Honorarios verificación 0 km', 475: '08- Certificación de firmas',
  492: '09- Patentamiento', 206: '10- Arancel AFIP Personas Físicas',
  433: '10- Arancel AFIP Personas Físicas', 425: '12- Arancel 1%',
  441: '14- Sellado de Factura CABA 3%', 442: '15- Sellado de Factura Pcia Bs As 3%',
  416: '16- Sellado de Fac otras jurisdicciones', 37: '18- Inscripción de prenda',
  212: '20- Sellado de Prenda', 210: '21- Gastos de Financiación',
  156: '23- Gastos de Unidad Usada', 546: '32- Garantía Extendida',
  569: '33- TAG TelePASE',
  // Verificados cruzando el importe de gastoxprevta contra el concepto del lado
  // emitido (comprobantesdetallesgastos): importe = gravado × 1,21 + exento.
  // (ej. 468: PV 06943/3 100090,91×1,21=121110.)
  468: 'A. Costo Unidad', 209: '13- Arancel 2%', 489: '11- Arancel AFIP Personas Jurídicas',
  407: '22- Accesorios', 483: '26- Transferencia Usado', 351: '27- Derecho de Adjudicación',
  376: '28- Gastos Prestación de Serv. Autoahorro', 500: '31- Retención Ganancias',
  536: 'Gastos Varios',
};

// NÚCLEO de la conciliación de UNA preventa. Recibe las líneas ya normalizadas a
// { cod, concepto, iva, neto, rate } y devuelve las líneas conciliadas + alertas
// + fin + difFavor + patenta + desglose. Lo usan DOS caminos con la MISMA lógica,
// para que la auditoría sea idéntica antes y después de facturar:
//  · lado EMITIDO (getConciliacionGastos): saca iva/neto de gravado/exento del
//    comprobante de Servicios ya facturado.
//  · lado "A FACTURAR" (getGastosMap): saca iva/neto de gastoxprevta.importe (el
//    importe es CON iva en los gravados, y neto=importe en los exentos —sellados,
//    aranceles—; verificado 1:1 contra el lado emitido).
// `m` = { prov, fecha }. Devuelve además { deMas, faltan } para los totales.
// `preFact` = true cuando es "a facturar" (antes de emitir): saltea el informe
// inhibido, que nunca viaja en gastoxprevta (no es una línea que cargue el
// vendedor), así no daría "falta" en el 100% de las financiadas por ruido.
// `dcFin` = filas de detcash FIN de ESTA pv, ya prefetcheadas en lote por el
// caller (_dcFinLotes). Antes cada PV hacía su propio UrlFetch acá adentro →
// cientos de fetches por corrida → cuota diaria de urlfetch agotada (30-jun, 5-jul).
function _conciliarPV(rawLineas, m, qbRates, dcFin, pv, preFact) {
  let base = 0, patent = 0, prenda = 0, financ = 0;
  let arMonto = 0, arRate = null, seMonto = 0, q21Neto = 0, tieneInsPrenda = false, tieneSelloPrenda = false, tieneInhib = false;
  const lineas = [];
  rawLineas.forEach((l) => {
    const cod = l.cod, iva = Number(l.iva) || 0, neto = Number(l.neto) || 0;
    if (cod === 12 || cod === 13) { arMonto = neto; arRate = l.rate; }
    if (cod >= 14 && cod <= 16) seMonto = neto;
    if (cod === 18) tieneInsPrenda = true;
    if (cod === 20) tieneSelloPrenda = true;
    if (cod === 21) q21Neto += neto;
    if (/inhib/i.test(String(l.concepto))) tieneInhib = true;
    if (cod >= 9 && cod <= 16) patent += iva;
    else if (cod >= 17 && cod <= 20) prenda += iva;
    else if (cod === 21) financ += iva;
    else base += iva;
    lineas.push({ cod: cod, concepto: String(l.concepto || ''), cobrado: Math.round(iva), correcto: null, dif: 0, estado: 'ok' });
  });
  const prov = String(m.prov || '').toUpperCase();
  const patenta = patent > 1 ? 'TG' : 'CLIENTE';
  const expRate = SELLO_INSC.hasOwnProperty(prov) ? SELLO_INSC[prov] : null;
  const baseImp = arRate ? arMonto / arRate : 0;
  const alertas = [];
  let deMas = 0, faltan = 0;

  // PUNTO 4 — sellado vs tasa de la provincia
  if (patenta === 'TG' && seMonto > 0 && baseImp > 0) {
    const ln = lineas.filter((x) => x.cod >= 14 && x.cod <= 16)[0];
    if (expRate === null) { if (ln) ln.estado = 'revisar'; alertas.push('Provincia ' + m.prov + ' sin tasa de referencia'); }
    else {
      const correcto = Math.round(baseImp * expRate);
      const dif = Math.round(seMonto - correcto);   // + = cobró de más
      // Tolerancia: hasta $100 de diferencia = OK (redondeos); más que eso se marca.
      if (ln) { ln.correcto = correcto; ln.dif = dif; ln.estado = (Math.abs(dif) <= SELLO_TOLERANCIA) ? 'ok' : 'mal'; }
      if (ln && ln.estado === 'mal') { alertas.push('Sellado ' + (Math.round((seMonto / baseImp) * 10000) / 100) + '% vs ' + (expRate * 100) + '% (' + (dif > 0 ? 'cobró de más' : 'cobró de menos') + ' ' + Math.abs(dif).toLocaleString('es-AR') + ')'); if (dif > 0) deMas += dif; else faltan += -dif; }
    }
  }
  // PUNTO 8 — quebranto vs plan VWFS (sobre monto financiado real de detcash).
  // Solo se puede validar si detcash ya tiene el monto financiado (montoFin>0):
  // antes de facturar puede no estar cargado todavía, así que no se marca alerta.
  let fin = null;
  if (financ > 0) {
    let montoFin = 0, financiador = '';
    const dc = dcFin || [];
    dc.forEach((r) => { const imp = Number(r.importe) || 0; if (imp > 0) { montoFin += imp; const fi = _finInfo(r.motivo); if (fi) financiador = fi.nombre; } });
    const impliedQb = montoFin > 0 ? q21Neto / montoFin : 0;
    const planOk = qbRates.some((q) => Math.abs(q / 100 - impliedQb) < 0.003);
    const esFijoSinQb = q21Neto <= 120000;
    const ok = (montoFin <= 0) || planOk || esFijoSinQb;   // sin monto financiado no se puede validar → no alerta
    fin = { montoFin: Math.round(montoFin), financiador: financiador, quebrantoNeto: Math.round(q21Neto), pct: Math.round(impliedQb * 1000) / 10, ok: ok, sinDato: montoFin <= 0 };
    const lnq = lineas.filter((x) => x.cod === 21)[0];
    if (lnq && !ok && montoFin > 0) { lnq.estado = 'revisar'; alertas.push('Quebranto ' + fin.pct + '% no coincide con ningún plan VWFS'); }
  }
  // PUNTO 5 — prenda incompleta (sellado de prenda sin inscripción)
  if (tieneSelloPrenda && !tieneInsPrenda) alertas.push('Sellado de prenda sin inscripción de prenda');
  // PUNTO 7 — informe inhibido (solo PVs nuevas que financian; no aplica al
  // "a facturar": el inhibido no viaja en gastoxprevta, se agrega al emitir)
  if (!preFact && financ > 0 && m.fecha >= INHIBIDO_DESDE && !tieneInhib) {
    lineas.push({ cod: 99, concepto: 'Informe inhibido (falta)', cobrado: 0, correcto: INFORME_INHIBIDO, dif: -INFORME_INHIBIDO, estado: 'falta' });
    alertas.push('Falta informe inhibido $' + INFORME_INHIBIDO.toLocaleString('es-AR'));
    faltan += INFORME_INHIBIDO;
  }
  const difFavor = lineas.reduce((a, x) => a + (Number(x.dif) || 0), 0);
  return {
    patenta: patenta,
    total: Math.round(base + patent + prenda + financ),
    desglose: { base: Math.round(base), patent: Math.round(patent), prenda: Math.round(prenda), financ: Math.round(financ) },
    fin: fin, lineas: lineas, alertas: alertas, difFavor: Math.round(difFavor),
    estado: alertas.length ? 'alerta' : 'ok', deMas: deMas, faltan: faltan,
  };
}

// detcash FIN (monto financiado real) para MUCHAS PVs en lotes de 50, una sola
// pasada. pvNums = ['08035/1', ...] SIN el prefijo 'PV ' (con ceros, como viene
// de referencia). Devuelve { '08035/1': [filas] }. Lotes chicos: la réplica capea
// ~1000 filas/respuesta, y FIN son 1-2 filas por PV, así que sobra margen.
function _dcFinLotes(ovs, pvNums) {
  const map = {};
  for (let i = 0; i < pvNums.length; i += 50) {
    const lote = pvNums.slice(i, i + 50).map((n) => '"PV ' + n + '"').join(',');
    for (const r of ovs('/detcash?select=referencia,importe,motivo&motivo=ilike.FIN*&referencia=in.(' + encodeURIComponent(lote) + ')&limit=1000')) {
      const pv = String(r.referencia || '').replace(/^PV\s+/i, '');
      (map[pv] = map[pv] || []).push(r);
    }
  }
  return map;
}

function getConciliacionGastos(params) {
  const mes = String((params && params.mes) || '').match(/^\d{4}-\d{2}$/) ? params.mes : _yyyyMm(new Date());
  const desde = (mes + '-01') < GASTOS_DESDE ? GASTOS_DESDE : mes + '-01';
  const y = Number(mes.slice(0, 4)), mo = Number(mes.slice(5, 7));
  const nm = (mo === 12) ? (y + 1) + '-01-01' : y + '-' + ('0' + (mo + 1)).slice(-2) + '-01';
  const ovs = (path) => {
    const res = UrlFetchApp.fetch(OVERSOFT_URL + path, { headers: { apikey: OVERSOFT_KEY, Authorization: 'Bearer ' + OVERSOFT_KEY }, muteHttpExceptions: true });
    return res.getResponseCode() < 300 ? JSON.parse(res.getContentText()) : [];
  };
  // Cualquier PV ('PV NNNNN/N'), todas las sucursales/tipos (antes solo /1).
  const esPv = (ref) => ref.indexOf('PV ') === 0 && /\/\d+$/.test(ref);

  // 1) comprobante de la venta (auto) -> provincia + fecha por PV
  const autos = ovs('/comprobantes?tipo=ilike.Automoviles*&fecha=gte.' + desde + '&fecha=lt.' + nm + '&select=referencia,provincia,fecha,preciolistaneto&limit=3000');
  const meta = {};
  autos.forEach((r) => {
    const ref = String(r.referencia || ''); if (!esPv(ref)) return;
    const pv = ref.replace('PV ', '');
    if (!meta[pv]) meta[pv] = { prov: String(r.provincia || ''), fecha: String(r.fecha || '').slice(0, 10), lista: Number(r.preciolistaneto) || 0 };
  });
  // 2) comprobante de gastos (Servicios) -> dedup por PV (mayor total, no anulado)
  const serv = ovs('/comprobantes?tipo=ilike.Servicios*&fecha=gte.' + desde + '&fecha=lt.' + nm + '&anulada=eq.false&select=comprobanteid,referencia,total&limit=4000');
  const gComp = {};
  serv.forEach((r) => {
    const ref = String(r.referencia || ''); if (!esPv(ref)) return;
    const pv = ref.replace('PV ', ''), t = Number(r.total) || 0;
    if (!gComp[pv] || t > gComp[pv].total) gComp[pv] = { id: r.comprobanteid, total: t };
  });
  // 3) tasas de quebranto válidas (planes VWFS). portal_campanas tiene RLS: el anon
  // no lo lee, así que va con la service key (la misma de las escrituras).
  let qbRates = [];
  try {
    const svc = PropertiesService.getScriptProperties().getProperty('SUPA_SERVICE');
    if (svc) {
      const res = UrlFetchApp.fetch(SUPA_URL + '/portal_campanas?select=quebranto_pct', { headers: { apikey: svc, Authorization: 'Bearer ' + svc }, muteHttpExceptions: true });
      if (res.getResponseCode() < 300) qbRates = JSON.parse(res.getContentText()).map((c) => Number(c.quebranto_pct) || 0);
    }
  } catch (e) {}

  // Detalles de gastos en LOTES de 50 comprobantes (antes: 1 fetch por PV, que
  // multiplicado por meses × 144 precalentados/día reventaba la cuota de urlfetch).
  const detByComp = {};
  const compIds = Object.keys(gComp).map((pv) => gComp[pv].id);
  for (let i = 0; i < compIds.length; i += 50) {
    for (const d of ovs('/comprobantesdetallesgastos?select=comprobanteid,concepto,montogravado,montoexento&comprobanteid=in.(' + compIds.slice(i, i + 50).join(',') + ')&limit=1000')) {
      (detByComp[d.comprobanteid] = detByComp[d.comprobanteid] || []).push(d);
    }
  }
  // Líneas normalizadas por PV; con eso sé qué PVs financian (cod 21 con monto)
  // y traigo su detcash FIN también en lotes, antes de conciliar.
  const lineasByPv = {};
  Object.keys(gComp).forEach((pv) => {
    const det = detByComp[gComp[pv].id] || [];
    lineasByPv[pv] = det.map((l) => ({ cod: _gCod(l.concepto), concepto: String(l.concepto || ''), iva: _gIva(l), neto: _gNeto(l), rate: _gRate(l.concepto) }));
  });
  const pvsFin = Object.keys(lineasByPv).filter((pv) => lineasByPv[pv].reduce((a, l) => a + (l.cod === 21 ? (Number(l.iva) || 0) : 0), 0) > 0);
  const dcFin = _dcFinLotes(ovs, pvsFin);

  const filas = [];
  let totDeMas = 0, totFaltan = 0;
  Object.keys(gComp).forEach((pv) => {
    const m = meta[pv] || { prov: '', fecha: '', lista: 0 };
    const c = _conciliarPV(lineasByPv[pv], m, qbRates, dcFin[pv] || [], pv);
    totDeMas += c.deMas; totFaltan += c.faltan;
    filas.push({
      pv: pv, prov: m.prov, fecha: m.fecha, patenta: c.patenta,
      total: c.total, desglose: c.desglose, fin: c.fin, lineas: c.lineas,
      alertas: c.alertas, difFavor: c.difFavor, estado: c.estado,
    });
  });
  filas.sort((a, b) => a.pv.localeCompare(b.pv));
  return {
    mes: mes, filas: filas, total: filas.length,
    conAlerta: filas.filter((f) => f.estado === 'alerta').length,
    sumGastos: filas.reduce((a, f) => a + f.total, 0),
    cobradoDeMas: Math.round(totDeMas), faltaCobrar: Math.round(totFaltan),
    updatedAt: new Date().toISOString(),
  };
}

// Mapa pv→gasto (total + desglose por grupo + líneas por concepto + conciliación)
// de TODOS los meses con control de gastos (desde GASTOS_DESDE). Reúsa la
// conciliación por mes. Lo consumen las solapas Ventas y Adm. ventas para
// mostrar el gasto real por PV con su desglose clickeable. La key es la PV
// normalizada (_normPv, ej. "8035/1") para matchear con ambas solapas.
function getGastosMap() {
  const mesActual = _yyyyMm(new Date());
  let y = Number(GASTOS_DESDE.slice(0, 4)), mo = Number(GASTOS_DESDE.slice(5, 7));
  const ya = Number(mesActual.slice(0, 4)), ma = Number(mesActual.slice(5, 7));
  const meses = [];
  while (y < ya || (y === ya && mo <= ma)) { meses.push(y + '-' + ('0' + mo).slice(-2)); mo++; if (mo > 12) { mo = 1; y++; } }
  const map = {};
  meses.forEach((mes) => {
    try {
      const r = getConciliacionGastos({ mes: mes });
      (r.filas || []).forEach((f) => {
        map[_normPv(f.pv)] = {
          total: f.total, desglose: f.desglose, lineas: f.lineas, fin: f.fin,
          prov: f.prov, patenta: f.patenta, alertas: f.alertas, difFavor: f.difFavor, estado: f.estado, mes: mes,
        };
      });
    } catch (e) {}
  });

  // Gastos "A FACTURAR" (cargados en la preventa por el vendedor pero sin emitir
  // todavia como comprobante de Servicios). Vienen de gastoxprevta (factura vacia).
  // Para las PVs que aun no tienen gasto emitido, mostramos lo cargado al instante
  // (igual que el precio de la unidad), marcado como "a facturar". Acotado a las
  // preventas desde GASTOS_DESDE para no traer las ~42k filas historicas.
  try {
    const ovs = (path) => {
      const res = UrlFetchApp.fetch(OVERSOFT_URL + path, { headers: { apikey: OVERSOFT_KEY, Authorization: 'Bearer ' + OVERSOFT_KEY }, muteHttpExceptions: true });
      return res.getResponseCode() < 300 ? JSON.parse(res.getContentText()) : [];
    };
    // Provincia + fecha por PV (del comprobante de auto) para poder AUDITAR el
    // "a facturar" igual que lo emitido (sellado vs provincia, etc). Keyeado por
    // _normPv para matchear con las PVs de gastoxprevta.
    const metaAf = {};
    // PAGINADO: la replica corta en 1000 filas por respuesta y el limit=5000 se
    // ignoraba EN SILENCIO (28-10-2026: 1266 comprobantes, volvian 1000; las 266
    // PVs que faltaban quedaban "sin dato" en la auditoria). El order es
    // obligatorio: sin orden estable el offset repite o saltea filas.
    const ovsPag = (path) => {
      const out = [];
      for (let off = 0; off <= 50000; off += 1000) {
        const ch = ovs(path + '&limit=1000&offset=' + off);
        out.push.apply(out, ch);
        if (ch.length < 1000) break;
      }
      return out;
    };
    ovsPag('/comprobantes?tipo=ilike.Automoviles*&fecha=gte.' + GASTOS_DESDE + '&select=referencia,provincia,fecha&order=comprobanteid.asc').forEach((r) => {
      const ref = String(r.referencia || ''); if (ref.indexOf('PV ') !== 0) return;
      const k = _normPv(ref); if (!metaAf[k]) metaAf[k] = { prov: String(r.provincia || ''), fecha: String(r.fecha || '').slice(0, 10) };
    });
    // Tasas de quebranto válidas (planes VWFS) — misma fuente que la conciliación.
    let qbRates = [];
    try {
      const svc = PropertiesService.getScriptProperties().getProperty('SUPA_SERVICE');
      if (svc) {
        const res = UrlFetchApp.fetch(SUPA_URL + '/portal_campanas?select=quebranto_pct', { headers: { apikey: svc, Authorization: 'Bearer ' + svc }, muteHttpExceptions: true });
        if (res.getResponseCode() < 300) qbRates = JSON.parse(res.getContentText()).map((c) => Number(c.quebranto_pct) || 0);
      }
    } catch (e) {}

    const pvs = ovs('/preventas?select=prevtaid&anulada=not.is.true&tipopv=eq.O&fecha=gte.' + GASTOS_DESDE + '&limit=3000');
    const ids = pvs.map((p) => p.prevtaid).filter((x) => x || x === 0);
    const raw = {};  // normPv -> [{gxid, gastoid, importe}] (crudas, a facturar)
    const origPv = {};  // normPv -> 'NNNNN/N' (con ceros, para matchear detcash)
    // Lotes chicos (25 PVs): la réplica capea ~1000 filas/respuesta. Filtro por
    // prevtaid solo (sin %20/* ni eq.vacio en la URL, que Apps Script encodea raro)
    // y descarto en JS lo ya facturado y lo que no sea la PV (ej. remitos GR).
    for (let i = 0; i < ids.length; i += 25) {
      const rows = ovs('/gastoxprevta?prevtaid=in.(' + ids.slice(i, i + 25).join(',') + ')&select=prevtanro,gastoid,importe,factura,gastosxprevtaid&limit=3000');
      rows.forEach((r) => {
        if (String(r.factura || '') !== '') return;            // solo lo que esta a facturar
        if (!/^PV\s/i.test(String(r.prevtanro || ''))) return; // solo la PV (no GR/otros)
        const pv = _normPv(r.prevtanro); if (!pv) return;
        if (!raw[pv]) { raw[pv] = []; origPv[pv] = String(r.prevtanro).replace(/^PV\s+/i, ''); }
        raw[pv].push({ gxid: Number(r.gastosxprevtaid) || 0, gastoid: r.gastoid, importe: Math.round(Number(r.importe) || 0) });
      });
    }
    // Dedup "última carga": si se editó/recargó el paquete de gastos, Oversoft borra
    // las filas viejas pero la réplica las conserva unos días (filas duplicadas, ej.
    // 8720/3). Cada carga es una corrida de gastosxprevtaid ESTRICTAMENTE consecutivos
    // (paso 1); me quedo con la última corrida (la actual) cortando en el último salto
    // de id. Umbral > 3 (antes > 10): verificado sobre las PVs "a facturar" vivas, los
    // saltos ENTRE cargas son siempre ≥ 4 (4, 9, 13, 19, 36…) y NUNCA hay saltos
    // internos de 2-3 dentro de un paquete. Con > 10 se colaba la PV 08074/1 (salto de
    // 9 entre el bloque viejo y el nuevo) → sumaba las dos cargas y duplicaba el
    // desglose (Costo Unidad ×2, Patent/Sellado/Arancel repetidos). > 3 corta ese caso
    // y deja intacto el punto de corte del resto (ej. 08069/1 sigue cortando en su 36).
    const af = {};
    const prep = {};   // normPv -> { cur, rawLineas, m } (1ra pasada, sin fetches)
    Object.keys(raw).forEach((pv) => {
      const rows = raw[pv].sort((a, b) => a.gxid - b.gxid);
      let cut = 0;
      for (let i = 1; i < rows.length; i++) if (rows[i].gxid - rows[i - 1].gxid > 3) cut = i;
      const cur = rows.slice(cut);
      // Auditoría PRELIMINAR (antes de facturar): mismo núcleo que lo emitido.
      // gastoxprevta.importe es CON iva en los gravados; neto=importe/1,21 solo en
      // la financiación (cod 21, gravada), y neto=importe en los exentos (sellados,
      // aranceles, formularios) — que son los que usa el cálculo de sellado.
      const rawLineas = cur.map((r) => {
        const name = GASTO_NOMBRES[r.gastoid] || ('Gasto #' + r.gastoid);
        const cod = _gCod(name);
        return { cod: cod, concepto: name, iva: r.importe, neto: (cod === 21 ? r.importe / 1.21 : r.importe), rate: _gRate(name) };
      });
      // Provincia: la PV pendiente todavía no tiene comprobante de auto, así que el
      // metaAf casi nunca la trae. La jurisdicción del sellado la delata el gastoid
      // del concepto: 441 = CABA, 442 = Pcia Bs As (416 = otras, queda sin tasa).
      let prov = (metaAf[pv] || {}).prov || '';
      if (!prov) {
        if (cur.some((r) => r.gastoid === 441)) prov = 'CAPITAL FEDERAL';
        else if (cur.some((r) => r.gastoid === 442)) prov = 'BUENOS AIRES';
      }
      const m = { prov: prov, fecha: (metaAf[pv] || {}).fecha || '' };
      prep[pv] = { cur: cur, rawLineas: rawLineas, m: m };
    });
    // 2da pasada: detcash FIN de las PVs que financian, en LOTES (antes 1 fetch
    // por PV dentro de _conciliarPV → cuota urlfetch), y recién ahí concilio.
    const pvsFinAf = Object.keys(prep)
      .filter((pv) => prep[pv].rawLineas.reduce((a, l) => a + (l.cod === 21 ? (Number(l.iva) || 0) : 0), 0) > 0)
      .map((pv) => origPv[pv] || pv);
    const dcFinAf = _dcFinLotes(ovs, pvsFinAf);
    Object.keys(prep).forEach((pv) => {
      const p = prep[pv], num = origPv[pv] || pv;
      const c = _conciliarPV(p.rawLineas, p.m, qbRates, dcFinAf[num] || [], num, true);
      af[pv] = { total: p.cur.reduce((s, r) => s + r.importe, 0), c: c, prov: p.m.prov };
    });
    Object.keys(af).forEach((pv) => {
      if (map[pv]) return;   // ya tiene gasto emitido/conciliado: ese manda
      const c = af[pv].c;
      map[pv] = {
        total: af[pv].total, sinEmitir: true, estado: 'afacturar',
        // conciliación preliminar (misma forma que lo emitido, la usa el front)
        lineas: c.lineas, desglose: c.desglose, fin: c.fin, alertas: c.alertas,
        difFavor: c.difFavor, patenta: c.patenta, prov: af[pv].prov,
      };
    });
  } catch (e) {}

  // Override manual: gastos bonificados (no se facturan) -> verde en vez de ambar.
  // Marca la PV como bonificada; el front la pinta en verde y no alarma.
  Object.keys(GASTOS_BONIFICADO_OK).forEach((pv) => {
    if (GASTOS_BONIFICADO_OK[pv] && map[pv]) map[pv].bonificado = true;
  });

  return { gastos: map, desde: GASTOS_DESDE, meses: meses, updatedAt: new Date().toISOString() };
}

// ====== VENTAS desde Oversoft + margen desde la BT (reemplazo de getVentas) ======
// Arma la lista de ventas como Adm.ventas (Oversoft) y calcula la ganancia por
// venta con la BT del mes de cada venta (igual que el motor), SIN leer la hoja.
// Endpoint paralelo tipo=ventasv2 para validar contra la hoja antes de cortar.
// Sin argumento: mes actual por fórmula + meses cerrados de ventas_hist.
// Con targetMes ('yyyy-mm'): calcula SOLO ese mes por fórmula (para congelarlo).
function getVentasV2(targetMes) {
  const h = { headers: { apikey: OVERSOFT_KEY, Authorization: 'Bearer ' + OVERSOFT_KEY }, muteHttpExceptions: true };
  const get = (path) => { const res = UrlFetchApp.fetch(OVERSOFT_URL + path, h); return res.getResponseCode() < 300 ? JSON.parse(res.getContentText()) : []; };

  const desdeStr = VENTAS_MES_MINIMO + '-01';
  const pvs = get('/preventas?select=prevtaid,numero,fecha,vendedorid,unidadid,modelo,precioventa,tasadeivaid,comentario,comentarioaux&anulada=not.is.true&tipopv=eq.O&fecha=gte.' + desdeStr + '&order=prevtaid.desc&limit=3000');

  // unidades (serie + color) en lotes de 100
  const uidSet = {}; for (const p of pvs) if (p.unidadid) uidSet[p.unidadid] = true;
  const uids = Object.keys(uidSet); const unis = {};
  for (let i = 0; i < uids.length; i += 100) for (const u of get('/unidades?select=unidadid,serie,color,fechapatentamiento&unidadid=in.(' + uids.slice(i, i + 100).join(',') + ')')) unis[u.unidadid] = u;
  const colorDe = {};
  for (const c of get('/colores?select=colorid,descripcion&limit=2000')) colorDe[String(c.colorid)] = String(c.descripcion || '').trim();

  const vend = {};
  for (const v of get('/vendedores?select=vendedorid,nombre&limit=2000')) vend[v.vendedorid] = String(v.nombre || '').trim();

  // AA confiable: una PV con movimiento VTPDA en detcash es Autoahorro (plan de
  // ahorro), aunque el comentario no diga "G-O". Es la MISMA señal que usa
  // getAdmVentas. Antes Ventas exigía /8 + comentario "G-O" → una AA sin esa
  // leyenda quedaba sin marcar y se le tomaban incentivos que no cobra, inflando
  // el margen. Solo consulto las PVs del mes objetivo (las que se calculan por
  // fórmula; los meses cerrados ya vienen congelados de ventas_hist).
  const mesActualV0 = _yyyyMm(new Date());
  // Congeladas (ventas_hist) = fotos finales de autos YA PATENTADOS de meses
  // cerrados. Las traigo temprano para saber qué PVs NO recalcular por fórmula.
  // Un auto de mes cerrado que NO está congelado (no patentado, o patentado pero
  // aún sin congelar) se calcula EN VIVO acá → editable (lee ventas_manual + comentario).
  let histRows = [];
  if (!targetMes) { try { histRows = _supaGet('/ventas_hist?select=*&mes=lt.' + mesActualV0 + '&order=mes.desc,preventa.desc'); } catch (e) { histRows = []; } }
  const frozenPv = {}; for (const h of histRows) frozenPv[_normPv(h.preventa)] = true;
  // ¿esta PV se calcula por fórmula? (mismo criterio que el loop de abajo)
  const calcPorFormula = (p) => {
    const mk = String(p.fecha || '').slice(0, 7);
    if (mk < VENTAS_MES_MINIMO) return false;
    if (targetMes) return mk === targetMes;
    return mk === mesActualV0 || !frozenPv[_normPv(p.numero)];   // mes actual, o cerrado sin congelar
  };
  const vtpdaSet = {};
  const numsObj = pvs.filter(calcPorFormula).map(p => p.numero).filter(Boolean);
  for (let i = 0; i < numsObj.length; i += 50) {
    const lote = numsObj.slice(i, i + 50).map(n => '"' + n + '"').join(',');
    for (const r of get('/detcash?select=referencia&origen=eq.VTPDA&referencia=in.(' + encodeURIComponent(lote) + ')&limit=1000')) vtpdaSet[r.referencia] = true;
  }

  // desc modelo (codigodecompra → descripcion operativa)
  const desc = {}; let off = 0;
  for (let i = 0; i < 12; i++) { const ch = get('/modelos?select=codigodecompra,descripcionoperativa&order=modeloid&limit=1000&offset=' + off); for (const m of ch) if (m.codigodecompra) desc[String(m.codigodecompra).trim()] = m.descripcionoperativa; if (ch.length < 1000) break; off += 1000; }

  // catálogo + BT por mes + incentivos por mes (Supabase) — para el margen
  const catByNorm = {};
  for (const c of _supaGet('/catalogo_modelos?select=codigo,nombre_corto,nombre_bt&activo=eq.true')) {
    if (c.nombre_corto) catByNorm[_ntrim(c.nombre_corto)] = c;
    if (c.nombre_bt) catByNorm[_ntrim(c.nombre_bt)] = c;
  }
  const btPorMes = {};
  for (const p of _supaGet('/precios_lista?select=mes,modelo,precio_lista,costo_concesionario')) {
    if (!btPorMes[p.mes]) btPorMes[p.mes] = {};
    btPorMes[p.mes][p.modelo] = p;
  }
  const incPorMes = {};
  for (const r of _supaGetAll('/incentivos?select=mes,nombre_corto,tipo,monto_civa')) {
    if (!incPorMes[r.mes]) incPorMes[r.mes] = {};
    if (!incPorMes[r.mes][r.nombre_corto]) incPorMes[r.mes][r.nombre_corto] = {};
    incPorMes[r.mes][r.nombre_corto][r.tipo] = Number(r.monto_civa) || 0;
  }
  const ncDe = (codFull) => { const d = desc[String(codFull || '').trim()]; return d ? _ncFix(codFull, catByNorm[_ntrim(d)] || null, catByNorm) : null; };

  // Patentamientos ANTICIPADOS por la adm (adm_ventas.patentada_manual): unidades
  // ya patentadas de verdad que Oversoft no deja marcar porque todavía no las
  // recibió físicamente. Cuentan igual que las de Oversoft — para el alcance del
  // objetivo (tramo 90/100) y para el mes de las condiciones comerciales —, pero
  // Oversoft le gana apenas carga la suya. Ver _patEfectiva en getAdmVentas.
  const patManPorPv = {};
  try {
    for (const r of _supaGet('/adm_ventas?select=preventa,patentada_manual&patentada_manual=not.is.null')) {
      const f = String(r.patentada_manual || '').slice(0, 10);
      if (f) patManPorPv[_normPv(r.preventa)] = f;
    }
  } catch (e) {}
  // Fecha de patentamiento efectiva de una PV: Oversoft manda, la adm anticipa.
  const fechaPatDe = (p) => String((unis[p.unidadid] || {}).fechapatentamiento || '').slice(0, 10)
    || patManPorPv[_normPv(p.numero)] || '';

  // ── Ajuste automático al tramo 100% del Performance Bonus (pedido 3-jul) ──
  // Durante el mes la ganancia se estima con el tramo 90% (fila `performance`).
  // Cuando un mes CIERRA con alcance >= 100% del objetivo de patentamientos, las
  // ventas cuyas CC son de ese mes pasan SOLAS al tramo 100 (fila `performance100`
  // de la circular; solo difiere en algunos modelos, ej. Amarok). Cada venta
  // ajustada expone además `gcia90Pesos` (la ganancia que hubiera sido al 90%)
  // para mostrar el premio por llegar al 100%. Medida de alcance = misma que el
  // panel Patentamientos/Trimestre: unidades vendidas (sin especiales) con fecha
  // de patentamiento en el mes, contra objetivos_pat.
  const patPorMes = {};
  for (const p of pvs) {
    if (_esEspecial(p.numero)) continue;
    const fp = fechaPatDe(p).slice(0, 7);
    if (fp) patPorMes[fp] = (patPorMes[fp] || 0) + 1;
  }
  let objPat = {};
  try { objPat = getObjetivosPat().objetivos || {}; } catch (e) {}
  const _cc100Cache = {};
  const alcanzo100 = (m) => {
    if (_cc100Cache[m] === undefined) {
      _cc100Cache[m] = m < mesActualV0 && Number(objPat[m]) > 0 && (patPorMes[m] || 0) >= Number(objPat[m]);
    }
    return _cc100Cache[m];
  };

  // Campos manuales (tabla ventas_manual, key = preventa normalizada): accesorios
  // y sin_comision (true = venta TG de gerencia confirmada sin comisión; null =
  // todavía no se respondió la pregunta → se toma comisión como siempre).
  const manV = {}, manSinCom = {};
  try {
    for (const m of _supaGet('/ventas_manual?select=preventa,accesorios,sin_comision')) {
      manV[m.preventa] = Number(m.accesorios) || 0;
      if (m.sin_comision === true || m.sin_comision === false) manSinCom[m.preventa] = m.sin_comision;
    }
  } catch (e) {}

  // Acc "escondido" en el gasto: el accesorio ingresa sin facturar y el vendedor
  // lo carga como una línea extra de Costo Unidad (gastoid 468) con importe ≠
  // FyF estándar bonificado (1.110.000 PVs < 02-10-2026; 1.300.000 desde). Lo detectamos y lo tomamos como
  // accesorios EN VIVO — la fórmula lo suma como ingreso PLENO (sin netear IVA:
  // al no facturarse, el IVA no se paga, y queda a favor). El FyF estándar NO
  // cuenta (es costo bonificado). "Manual manda": solo aplica si NO se cargó
  // accesorios a mano (>0). Fuente: gastoxprevta sin facturar (factura vacía).
  // FyF estándar POR FECHA DE LA PV: < 02-10-2026 → 1.110.000; desde → 1.300.000
  // (_esFyfStd). Sin fecha de la PV a mano acepta ambos.
  const accDet = {};   // normPv -> suma de líneas 468 ≠ FyF estándar (sin facturar)
  try {
    const fechaPvAcc = {};
    pvs.forEach((p) => { const k = _normPv(p.numero); if (k) fechaPvAcc[k] = String(p.fecha || '').slice(0, 10); });
    const idsAcc = pvs.filter(calcPorFormula).map((p) => p.prevtaid).filter((x) => x || x === 0);
    for (let i = 0; i < idsAcc.length; i += 25) {
      const rows = get('/gastoxprevta?gastoid=eq.468&prevtaid=in.(' + idsAcc.slice(i, i + 25).join(',') + ')&select=prevtanro,importe,factura&limit=3000');
      rows.forEach((r) => {
        if (String(r.factura || '') !== '') return;                 // ya facturado → no aplica
        const imp = Math.round(Number(r.importe) || 0);
        const pv = _normPv(r.prevtanro); if (!pv) return;
        if (imp <= 0 || _esFyfStd(imp, fechaPvAcc[pv])) return;      // FyF estándar (según fecha PV) no cuenta
        accDet[pv] = (accDet[pv] || 0) + imp;
      });
    }
  } catch (e) {}

  const cuentaPorMes = {}, acumPorMes = {};
  const filas = [];
  // Meses CERRADOS (< mes actual) = resultados congelados de la hoja (ventas_hist).
  // El mes ACTUAL se calcula con la fórmula (Oversoft+BT) acá abajo.
  const mesActualV = _yyyyMm(new Date());
  const seenPv = {};   // preventas calculadas por fórmula (para no duplicar con ventas_hist)
  // proceso cronológico (asc) para la gcia neta acumulada por mes
  for (const p of pvs.slice().reverse()) {
    if (!p.fecha) continue;
    const mesKey = String(p.fecha).slice(0, 7);
    if (!calcPorFormula(p)) continue;   // mes actual + meses cerrados sin congelar (no patentados)
    const patentado = !!fechaPatDe(p);
    seenPv[_normPv(p.numero)] = true;
    cuentaPorMes[mesKey] = (cuentaPorMes[mesKey] || 0) + 1;

    const monto = Number(p.precioventa) || 0;
    const ivaFrac = Number(p.tasadeivaid) === 3 ? 0.105 : 0.21;
    const u = unis[p.unidadid] || {};
    const nc = ncDe(p.modelo);
    const btMes = nc && btPorMes[mesKey] ? btPorMes[mesKey][nc.nombre_corto] : null;

    // Autoahorro: NO cobra condiciones comerciales → sin incentivos. Para estar
    // SEGUROS de que es AA exigimos DOS cosas: (1) PV terminada en "/8" Y (2) el
    // comentario menciona "G-O" / "GO" / "grupo y orden" (referencia del plan).
    // Una /8 que en realidad es venta normal (sin G-O) SÍ cobra incentivos.
    const _comAA = String(p.comentario || '') + ' ' + String(p.comentarioaux || '');
    const esAA = !!vtpdaSet[p.numero]
      || (String(p.numero || '').split('/').pop().trim() === '8'
        && (/\bG\s*-?\s*O\b/i.test(_comAA) || /grupo\s*y\s*orden/i.test(_comAA)));
    // PV especial/abierta (excepción manual): NO es AA, pero tampoco cobra
    // incentivos (precio inflado). Ver PV_ESPECIALES.
    const especial = _esEspecial(p.numero);
    const noInc = esAA || especial;   // no tomar incentivos

    // TG = el VENDEDOR es gerencia (TG / Maximiliano / Cata). Muchas de esas son
    // ventas de gerencia sin comisión. Si Fer confirmó que no lleva comisión
    // (ventas_manual.sin_comision = true), NO se cuenta la comisión como costo.
    // comisionResp = ya se respondió la pregunta (true/false).
    const vendNombre = vend[p.vendedorid] || '';
    const esTG = _matchVendedor(vendNombre) === 'TG';
    const comisionResp = manSinCom.hasOwnProperty(_normPv(p.numero));
    const sinComision = esTG && manSinCom[_normPv(p.numero)] === true;

    // ── Mes de las CONDICIONES COMERCIALES (regla acordada 1-jul): los
    // incentivos de fábrica siguen el mes de PATENTAMIENTO, no el de la venta.
    // Patentada → su mes real de patentamiento; pendiente → mes actual (mejor
    // estimación hasta que patente). El whosale NO: es por compra/facturación,
    // queda con el mes de la venta. Fallback: si el mes objetivo todavía no
    // tiene condiciones cargadas (circular no llegó), se usan las del mes de
    // venta. Los PRECIOS (lista/costo) siempre van por mes de venta (btMes).
    const fpat = fechaPatDe(p).slice(0, 7);
    let mesInc = (patentado && fpat) ? fpat : (mesActualV > mesKey ? mesActualV : mesKey);
    if (mesInc < mesKey) mesInc = mesKey;      // dato raro: patentada "antes" de la venta
    if (!incPorMes[mesInc]) mesInc = mesKey;   // ese mes aún sin condiciones cargadas
    let gciaPct = null, gciaPesos = null, gcia90Pesos = null, listaM = 0, breakdown = null;
    if (btMes && monto > 0) {
      listaM = Number(btMes.precio_lista) || 0;
      const costoC = Number(btMes.costo_concesionario) || 0;
      const im  = (incPorMes[mesInc] || {})[nc.nombre_corto] || {};
      const imV = (incPorMes[mesKey] || {})[nc.nombre_corto] || {};
      // Performance: tramo 90% mientras el mes corre; tramo 100% AUTOMÁTICO si el
      // mes de las CC ya cerró con el objetivo cumplido (alcanzo100 arriba).
      const cc90M  = noInc ? 0 : (Number(im.performance) || 0);
      const cc100M = noInc ? 0 : (Number(im.performance100) || 0);
      const usa100 = !noInc && cc100M > 0 && cc100M !== cc90M && alcanzo100(mesInc);
      const ccM = usa100 ? cc100M : cc90M;
      const tacM = noInc ? 0 : (Number(im.tactico) || 0);
      const whoM = noInc ? 0 : (Number(imV.whosale) || 0);
      const a1M  = noInc ? 0 : (Number(im.adicional1) || 0);
      const a2M  = noInc ? 0 : (Number(im.adicional2) || 0);
      const cupM = noInc ? 0 : (Number(im.cupo) || 0);
      const otrosM = tacM + whoM + a1M + a2M + cupM;
      // mismos costos que usa _gciaVentaPct (comisión 1,5% y IIBB max(1,4% vta neta, 10% margen neto))
      const dtoFrac = listaM > 0 ? (1 - monto / listaM) : 0;
      const comV  = sinComision ? 0 : ((dtoFrac > 0.05) ? (monto / (1 + ivaFrac)) * 0.015 : 0.015 * monto);
      const iibbV = Math.max(0.014 * monto * (1 - ivaFrac), 0.1 * (monto - costoC) * (1 - ivaFrac));
      breakdown = {
        esAA: esAA,
        especial: especial,
        sinComision: sinComision,
        mesCC: mesInc,   // mes de las condiciones aplicadas (patentamiento; venta si no hay)
        cc100Aplicado: usa100,   // el mes cerró al 100% → performance al tramo 100
        costos: { comision: Math.round(comV), iibb: Math.round(iibbV), costoRep: Math.round(costoC) },
        incentivos: { cc: Math.round(ccM), tactico: Math.round(tacM), whosale: Math.round(whoM), adic1: Math.round(a1M), adic2: Math.round(a2M), cupo: Math.round(cupM), total: Math.round(ccM + otrosM) },
      };
      gciaPct = _gciaVentaPct(monto, ivaFrac, listaM, costoC, ccM, otrosM, sinComision);
      // _gciaVentaPct devuelve gcia/(lista·(1−IVA)). La GANANCIA en $ (= col X de
      // la hoja) es gcia = pct · lista · (1−IVA). (Antes faltaba el (1−IVA) → las
      // pérdidas/ganancias salían infladas ~27%.)
      if (gciaPct !== null) gciaPesos = Math.round(gciaPct * listaM * (1 - ivaFrac));
      // Referencia al 90%: solo cuando el ajuste al 100% cambió el número, para
      // poder mostrar "resultado final vs lo que hubiera sido al 90%".
      if (usa100 && gciaPesos !== null) {
        const p90 = _gciaVentaPct(monto, ivaFrac, listaM, costoC, cc90M, otrosM, sinComision);
        if (p90 !== null) gcia90Pesos = Math.round(p90 * listaM * (1 - ivaFrac));
      }
    }
    // Manual manda: si se cargó accesorios a mano (>0) se usa ese; si no, el acc
    // detectado en el gasto 468 (≠ FyF). La fórmula lo SUMA como ingreso pleno.
    const _pvN = _normPv(p.numero);
    const accManual = manV[_pvN] || 0;
    const accAuto = accManual <= 0 && (accDet[_pvN] || 0) > 0;   // salió del gasto, no cargado a mano
    const acc = accManual > 0 ? accManual : (accDet[_pvN] || 0);
    if (gciaPesos !== null) {
      if (gcia90Pesos !== null) gcia90Pesos += acc;
      gciaPesos += acc;
      // % gcia neta (= col Y) = ganancia / (lista · (1−IVA)), ya con accesorios.
      if (listaM > 0) gciaPct = gciaPesos / (listaM * (1 - ivaFrac));
      acumPorMes[mesKey] = (acumPorMes[mesKey] || 0) + gciaPesos;
    }
    const comentario = [String(p.comentario || '').trim(), String(p.comentarioaux || '').trim()].filter(Boolean).join('\n');
    const mencionaAcc = /\bacc/i.test(comentario);

    filas.push({
      ventaNum: Number(p.prevtaid) || 0,
      fechaPvIso: String(p.fecha).slice(0, 10),
      fechaPvStr: String(p.fecha).slice(0, 10),
      mesKey: mesKey,
      patentado: patentado,
      preventaNum: String(p.numero || '').trim(),
      montoFc: monto,
      iva: ivaFrac * 100,
      serie: String(u.serie || '').trim(),
      modelo: desc[String(p.modelo || '').trim()] || String(p.modelo || ''),
      color: colorDe[String(u.color)] || '',
      gciaVtaPesos: gciaPesos,
      gcia90Pesos: gcia90Pesos,   // ganancia que hubiera sido al 90% (solo si aplicó tramo 100)
      gciaVtaPct: gciaPct,
      gciaNetaAcum: gciaPesos !== null ? acumPorMes[mesKey] : null,
      vendedor: _matchVendedor(vendNombre) || vendNombre,
      vendedorRaw: vendNombre,
      accesorios: acc,
      accAuto: accAuto,           // el acc salió del gasto 468 (≠ FyF), no cargado a mano
      comentario: comentario,
      mencionaAcc: mencionaAcc,
      esAA: esAA,
      especial: especial,
      esTG: esTG,                 // financiada por TG propio → habilita la pregunta de comisión
      sinComision: sinComision,   // confirmada venta gerencia sin comisión (no se cuenta)
      comisionResp: comisionResp, // ya se respondió la pregunta (sí/no) — si no, se muestra el prompt
      breakdown: breakdown,
      sinBt: !btMes,
      _dbg: btMes ? { nc: nc.nombre_corto, lista: Number(btMes.precio_lista)||0, costo: Number(btMes.costo_concesionario)||0,
        cc: Number(((incPorMes[mesKey]||{})[nc.nombre_corto]||{}).performance)||0,
        otros: (function(im){return (Number(im.tactico)||0)+(Number(im.whosale)||0)+(Number(im.adicional1)||0)+(Number(im.adicional2)||0)+(Number(im.cupo)||0);})((incPorMes[mesKey]||{})[nc.nombre_corto]||{}) } : null,
    });
  }
  filas.reverse(); // lo más nuevo arriba (mes actual, calculado)

  // Meses CERRADOS: traer los resultados congelados (ventas_hist). Solo en el
  // modo normal (sin targetMes) y solo meses ANTERIORES al actual (el actual
  // siempre sale de la fórmula, aunque ya esté congelado).
  if (!targetMes) try {
    for (const h of histRows) {
      if (seenPv[_normPv(h.preventa)]) continue;   // ya está viva por fórmula (sin congelar) → no duplicar
      cuentaPorMes[h.mes] = (cuentaPorMes[h.mes] || 0) + 1;
      filas.push({
        ventaNum: 0, fechaPvIso: h.fecha || '', fechaPvStr: h.fecha || '',
        mesKey: h.mes, preventaNum: h.preventa, montoFc: Number(h.monto) || 0, iva: null,
        serie: h.serie || '', modelo: h.modelo || '', color: h.color || '',
        gciaVtaPesos: h.gcia_pesos != null ? Number(h.gcia_pesos) : null,
        gcia90Pesos: h.gcia90_pesos != null ? Number(h.gcia90_pesos) : null,
        gciaVtaPct: h.gcia_pct != null ? Number(h.gcia_pct) : null,
        gciaNetaAcum: null, vendedor: h.vendedor || '', vendedorRaw: h.vendedor || '',
        accesorios: 0, comentario: '', mencionaAcc: false, sinBt: false, hist: true,
      });
    }
  } catch (e) {}

  const meses = Object.keys(cuentaPorMes).sort().reverse().map(k => ({ mesKey: k, label: _mesLabel(k), cuenta: cuentaPorMes[k] }));
  const sinBt = filas.filter(f => f.sinBt).length;
  const _incDbg = {
    meses: Object.keys(incPorMes),
    teraJun: (incPorMes['2026-06'] || {})['Tera Trend MSI MT'] || null,
    btMeses: Object.keys(btPorMes),
    btTeraJun: (btPorMes['2026-06'] || {})['Tera Trend MSI MT'] || null,
    catTera: catByNorm[_ntrim('Tera Trend MSI MT')] || null,
  };
  return { ventas: filas, meses: meses, mesActual: _yyyyMm(new Date()), sinBt: sinBt, fuente: 'oversoft+bt', _incDbg: _incDbg, syncOversoft: getOversoftSync(), updatedAt: new Date().toISOString() };
}

// Congela los RESULTADOS de la hoja "PVs" (la ganancia que Fer ya calculó, con
// sus criterios de cupos/costos) en ventas_hist, para los meses CERRADOS
// (< mes actual). El mes actual lo calcula la fórmula. Re-ejecutable (upsert);
// pisa los meses cerrados con lo último de la hoja. % = gcia/monto (consistente).
// Congela (guarda fijo) los resultados de la FÓRMULA de un mes en ventas_hist,
// para que no se recalcule más. Re-ejecutable (upsert).
function congelarMes(mes) {
  if (!/^\d{4}-\d{2}$/.test(String(mes || ''))) return { error: 'mes inválido (yyyy-mm)' };
  const r = getVentasV2(mes);   // calcula ESE mes por fórmula
  const rows = [];
  for (const v of (r.ventas || [])) {
    if (v.mesKey !== mes || typeof v.gciaVtaPesos !== 'number') continue;
    if (!v.patentado) continue;   // solo se congelan patentados; los no patentados siguen vivos/editables
    const pv = _normPv(v.preventaNum);
    if (!pv) continue;
    const monto = Math.round(Number(v.montoFc) || 0);
    rows.push({
      preventa: pv, mes: mes, fecha: v.fechaPvIso || null,
      modelo: v.modelo || '', color: v.color || '', serie: v.serie || '',
      vendedor: v.vendedor || '', monto: monto, gcia_pesos: Math.round(v.gciaVtaPesos),
      gcia90_pesos: (typeof v.gcia90Pesos === 'number') ? Math.round(v.gcia90Pesos) : null,
      gcia_pct: monto > 0 ? v.gciaVtaPesos / monto : null, updated_at: new Date().toISOString(),
    });
  }
  if (!rows.length) return { ok: true, congeladas: 0, mes: mes, nota: 'sin ventas para ese mes' };
  const hh = { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' };
  let ok = 0;
  for (let i = 0; i < rows.length; i += 200) {
    const lote = rows.slice(i, i + 200);
    const res = UrlFetchApp.fetch(SUPA_URL + '/ventas_hist?on_conflict=preventa', { method: 'post', headers: hh, payload: JSON.stringify(lote), muteHttpExceptions: true });
    if (res.getResponseCode() >= 300) return { error: 'congelar falló: ' + res.getContentText().slice(0, 200), ok: ok };
    ok += lote.length;
  }
  return { ok: true, congeladas: ok, mes: mes };
}

// Trigger: día 1 de cada mes congela el mes que recién cerró (el anterior).
function congelarMesAnteriorAuto() {
  const now = new Date();
  const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  console.log('congelarMesAnteriorAuto:', JSON.stringify(congelarMes(_yyyyMm(prev))));
}
function instalarTriggerCongelar() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'congelarMesAnteriorAuto') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('congelarMesAnteriorAuto').timeBased().onMonthDay(1).atHour(3).create();
  return { ok: true, instalado: 'congelarMesAnteriorAuto día 1 ~03:00' };
}

// ===================== PRECIOS (lista + costo) en Supabase =====================
// Reemplazo de "Actual BT": el esqueleto de precios vive en precios_lista
// (Supabase). modelo = nombre_corto del catálogo (la clave con la que el MOTOR y
// la fórmula de VENTAS buscan precio/costo). Escritura con SUPA_SERVICE (igual
// que el snapshot). Tras guardar se invalidan los cachés de motor/precios/ventas.

function getPreciosLista(mes) {
  // Meses con datos (para el selector y el fallback de abajo).
  const mesesSet = {};
  for (const r of _supaGet('/precios_lista?select=mes')) mesesSet[r.mes] = 1;
  const mesesArr = Object.keys(mesesSet).sort();  // asc
  // Si piden un mes explícito (yyyy-mm) se respeta. Si no, se usa el mes actual
  // SOLO si tiene precios cargados; si está vacío (ej. VW todavía no mandó la
  // lista del mes) cae al último mes cargado — misma lógica que el motor (getMotor),
  // así el panel nunca aparece en blanco. Ver [[panel-precios-circuito]].
  let m;
  if (/^\d{4}-\d{2}$/.test(String(mes || ''))) {
    m = mes;
  } else {
    const actual = _yyyyMm(new Date());
    m = mesesSet[actual] ? actual : (mesesArr.length ? mesesArr[mesesArr.length - 1] : actual);
  }
  const cat = _supaGet('/catalogo_modelos?select=codigo,nombre_corto,nombre_bt,orden&activo=eq.true&order=orden.asc.nullslast,nombre_corto.asc');
  const pl = _supaGet('/precios_lista?select=codigo,modelo,precio_lista,costo_concesionario,lista_num,cargado_at&mes=eq.' + m);
  const porModelo = {};
  let listaNum = null;
  for (const p of pl) { porModelo[p.modelo] = p; if (listaNum === null && p.lista_num) listaNum = p.lista_num; }
  const filas = cat.map(function (c) {
    const p = porModelo[c.nombre_corto] || null;
    return {
      codigo: p ? p.codigo : c.codigo, modelo: c.nombre_corto, nombreBt: c.nombre_bt || '',
      precioLista: p ? Number(p.precio_lista) : null,
      costo: (p && p.costo_concesionario != null) ? Number(p.costo_concesionario) : null,
      cargado: !!p, cargadoAt: p ? p.cargado_at : null,
    };
  });
  return {
    mes: m, listaNum: listaNum, filas: filas, meses: mesesArr.slice().reverse(),
    cargados: pl.length, faltan: filas.filter(function (f) { return !f.cargado; }).length,
    totalCatalogo: cat.length, updatedAt: new Date().toISOString(),
  };
}

function _svcHeadersPrecios() {
  const svc = PropertiesService.getScriptProperties().getProperty('SUPA_SERVICE');
  if (!svc) return null;
  return { apikey: svc, Authorization: 'Bearer ' + svc, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' };
}
function _listaNumDelMes(mes) {
  const ex = _supaGet('/precios_lista?select=lista_num&mes=eq.' + mes + '&limit=1');
  return (ex.length && ex[0].lista_num) ? ex[0].lista_num : parseInt(mes.replace('-', ''), 10);
}
function _invalidarCachePrecios() {
  try { const c = CacheService.getScriptCache(); c.remove('motor'); c.remove('precios'); } catch (e) {}
  try { _cacheDrop('ventas'); } catch (e) {}
}

// Guarda UNA fila (precio lista y/o costo) de un modelo en un mes.
function savePrecioLista(body) {
  const mes = String(body.mes || '');
  if (!/^\d{4}-\d{2}$/.test(mes)) return { error: 'mes inválido (yyyy-mm)' };
  const modelo = String(body.modelo || '').trim();
  if (!modelo) return { error: 'falta modelo (nombre_corto)' };
  const precio = Number(body.precioLista) || 0;
  if (precio <= 0) return { error: 'el precio de lista debe ser > 0' };
  const costo = (body.costo === '' || body.costo == null) ? null : (Number(body.costo) || 0);
  if (costo != null && costo < 0) return { error: 'costo inválido' };
  const h = _svcHeadersPrecios();
  if (!h) return { error: 'falta SUPA_SERVICE en Script Properties' };
  const row = {
    lista_num: Number(body.listaNum) || _listaNumDelMes(mes),
    mes: mes, codigo: String(body.codigo || '').trim() || modelo, modelo: modelo,
    precio_lista: precio, costo_concesionario: costo, cargado_at: new Date().toISOString(),
  };
  const res = UrlFetchApp.fetch(SUPA_URL + '/precios_lista?on_conflict=lista_num,modelo', { method: 'post', headers: h, payload: JSON.stringify([row]), muteHttpExceptions: true });
  if (res.getResponseCode() >= 300) return { error: 'guardar falló: ' + res.getContentText().slice(0, 200) };
  _invalidarCachePrecios();
  return { ok: true };
}

// Carga MASIVA de una lista nueva. body: { mes, listaNum?, filas:[{modelo,codigo?,precioLista,costo?}] }
// modelo DEBE ser el nombre_corto del catálogo (si no, el motor/ventas no lo encuentran).
function guardarPreciosListaBulk(body) {
  const mes = String(body.mes || '');
  if (!/^\d{4}-\d{2}$/.test(mes)) return { error: 'mes inválido (yyyy-mm)' };
  const filasIn = body.filas || [];
  if (!filasIn.length) return { error: 'sin filas' };
  const h = _svcHeadersPrecios();
  if (!h) return { error: 'falta SUPA_SERVICE' };
  // Validar nombres contra el catálogo (evita escribir un modelo que nadie lee).
  const validos = {};
  for (const c of _supaGet('/catalogo_modelos?select=nombre_corto&activo=eq.true')) validos[c.nombre_corto] = 1;
  const listaNum = Number(body.listaNum) || _listaNumDelMes(mes);
  const rows = [], errores = [], desconocidos = [];
  for (const f of filasIn) {
    const modelo = String(f.modelo || '').trim();
    const precio = Number(f.precioLista) || 0;
    if (!modelo || precio <= 0) { errores.push(modelo || '(sin modelo)'); continue; }
    if (!validos[modelo]) { desconocidos.push(modelo); continue; }   // no está en el catálogo
    rows.push({
      lista_num: listaNum, mes: mes, codigo: String(f.codigo || '').trim() || modelo, modelo: modelo,
      precio_lista: precio, costo_concesionario: (f.costo === '' || f.costo == null) ? null : (Number(f.costo) || 0),
      cargado_at: new Date().toISOString(),
    });
  }
  if (!rows.length) return { error: 'ninguna fila válida', errores: errores, desconocidos: desconocidos };
  let ok = 0;
  for (let i = 0; i < rows.length; i += 200) {
    const lote = rows.slice(i, i + 200);
    const res = UrlFetchApp.fetch(SUPA_URL + '/precios_lista?on_conflict=lista_num,modelo', { method: 'post', headers: h, payload: JSON.stringify(lote), muteHttpExceptions: true });
    if (res.getResponseCode() >= 300) return { error: 'guardar falló: ' + res.getContentText().slice(0, 200), ok: ok };
    ok += lote.length;
  }
  _invalidarCachePrecios();
  return { ok: true, guardadas: ok, errores: errores, desconocidos: desconocidos };
}

// MIGRACIÓN una-vez (re-ejecutable): lo que la administrativa YA cargó en la
// hoja "adm de ventas" (espejo "patentamientos") se vuelca a la tabla
// adm_ventas. Solo inserta PVs que NO existan en la tabla (lo cargado en el
// portal nunca se pisa). Cols hoja (0-based): 1=PV · 2=fecha PV · 5=mes pat
// (texto "ABRIL") · 6=patenta · 7=admin · 8=AA carpeta · 10=fecha liq ·
// 11=reventa/particular · 19=fecha pago VW.
function migrarAdmVentasDesdeHoja() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName('patentamientos');
  if (!sh) return { error: 'no encontré la hoja patentamientos' };
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return { migradas: 0 };
  const raw = sh.getRange(1, 1, lastRow, 20).getValues();
  const display = sh.getRange(1, 1, lastRow, 20).getDisplayValues();

  const existentes = {};
  try { for (const m of _supaGet('/adm_ventas?select=preventa')) existentes[m.preventa] = true; } catch (e) {}

  const isoDate = (v, d) => {
    const f = _parseFecha(v, d);
    return f ? Utilities.formatDate(f, 'America/Argentina/Buenos_Aires', 'yyyy-MM-dd') : null;
  };

  const rows = [];
  let saltadas = 0;
  for (let i = 1; i < raw.length; i++) {
    const pv = _normPv(display[i][1]);
    if (!pv || pv === '0' || !/\d/.test(pv)) continue;
    if (existentes[pv]) { saltadas++; continue; }
    existentes[pv] = true;   // dedup dentro de la propia hoja (filas repetidas)
    const fechaPv = _parseFecha(raw[i][2], display[i][2]);
    // mes pat: texto "ABRIL" → 'yyyy-mm' (año de la fecha PV; +1 si el mes es anterior)
    let mesPat = null;
    const mesNum = _MES_TXT_A_NUM[_norm(display[i][5])];
    if (mesNum && fechaPv) {
      let anio = fechaPv.getFullYear();
      if (parseInt(mesNum, 10) < fechaPv.getMonth() + 1) anio += 1;
      mesPat = anio + '-' + mesNum;
    }
    const limpio = (x) => { const s = String(x || '').trim(); return s || null; };
    const fila = {
      preventa: pv,
      mes_patentamiento:  mesPat,
      patenta:            limpio(display[i][6]),
      admin:              limpio(display[i][7]),
      tipo_carpeta:       limpio(display[i][8]),
      fecha_liquidacion:  isoDate(raw[i][10], display[i][10]),
      reventa_particular: limpio(display[i][11]),
      fecha_pago_vw:      isoDate(raw[i][19], display[i][19]),
      updated_by:         'migracion hoja',
    };
    // solo migrar filas que tengan ALGO cargado por la adm
    if (fila.mes_patentamiento || fila.patenta || fila.admin || fila.tipo_carpeta ||
        fila.fecha_liquidacion || fila.reventa_particular || fila.fecha_pago_vw) {
      rows.push(fila);
    }
  }
  if (rows.length) {
    const hh = { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY, 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates' };
    const res = UrlFetchApp.fetch(SUPA_URL + '/adm_ventas?on_conflict=preventa', { method: 'post', headers: hh, payload: JSON.stringify(rows), muteHttpExceptions: true });
    if (res.getResponseCode() >= 300) return { error: 'insert falló: ' + res.getContentText().slice(0, 300) };
  }
  try { _cacheDrop('admventas'); CacheService.getScriptCache().remove('patentamientos'); } catch (e) {}
  return { migradas: rows.length, yaExistian: saltadas };
}

// Upsert de los campos manuales de una carpeta (key = # preventa normalizado).
// Guarda los accesorios (manual) de una venta en ventas_manual (key=preventa norm).
function saveVentaManual(body) {
  const pv = _normPv(body.preventa || '');
  if (!pv) return { error: 'falta preventa' };
  // Upsert PARCIAL (merge-duplicates): solo se mandan los campos presentes en el
  // body, así setear sin_comision no pisa los accesorios cargados y viceversa.
  const row = { preventa: pv, updated_at: new Date().toISOString(), updated_by: String(body.usuario || '') };
  if (body.hasOwnProperty('accesorios')) row.accesorios = (body.accesorios === '' || body.accesorios == null) ? 0 : Math.round(Number(body.accesorios) || 0);
  if (body.hasOwnProperty('sin_comision')) {
    // '', null o 'pregunta' → vuelve a "sin responder" (null); true/false explícito.
    const sc = body.sin_comision;
    row.sin_comision = (sc === '' || sc == null || sc === 'pregunta') ? null : (sc === true || sc === 'true' || sc === 'no');
  }
  if (body.hasOwnProperty('corporativo')) {
    // Canal de la venta. null = automático (lo decide el comentario de la PV);
    // true/false = forzado a mano y manda sobre la detección. Una corporativa NO
    // cobra performance ni wholesale: solo el táctico corporativo (circular propia).
    const cp = body.corporativo;
    row.corporativo = (cp === '' || cp == null || cp === 'auto') ? null : (cp === true || cp === 'true' || cp === 'si');
  }
  const hh = { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' };
  const res = UrlFetchApp.fetch(SUPA_URL + '/ventas_manual?on_conflict=preventa', { method: 'post', headers: hh, payload: JSON.stringify(row), muteHttpExceptions: true });
  if (res.getResponseCode() >= 300) return { error: 'guardar falló: ' + res.getContentText().slice(0, 200) };
  return { ok: true, preventa: pv };
}

// Tras guardar un campo manual, en vez de TIRAR el cache de admventas (~45s de
// recálculo que pagaba el próximo que abría la solapa — con la adm guardando
// campos todo el día, Adm. ventas vivía fría y "estaba todo lento"), se PARCHEA
// la venta adentro del JSON cacheado: el único dato que cambió es ese campo
// manual, así que el resto del payload sigue válido. Si la PV no está en el
// cache (carpeta nueva), recién ahí se invalida para que recalcule.
function _admCachePatch(pv, campos) {
  try {
    const s = _cacheBigGet('admventas');
    if (!s) return;                                     // cache frío: nada que parchear
    const data = JSON.parse(s);
    const v = (data.ventas || []).find((x) => x.preventa === pv);
    if (!v) { _cacheDrop('admventas'); return; }        // PV nueva → recalcular
    v.manual = v.manual || {};
    Object.keys(campos).forEach((k) => { v.manual[k] = (campos[k] == null) ? '' : campos[k]; });
    _cacheBigPut('admventas', JSON.stringify(data), CACHE_TTL_WARM);
  } catch (e) { try { _cacheDrop('admventas'); } catch (e2) {} }
}

// Campos que SOLO puede tocar Monica (mas los duenios, que administran todo).
//
// El patentamiento anticipado no es un dato administrativo cualquiera: hace que
// la carpeta cuente para el objetivo del mes, y el alcance del objetivo define
// el tramo del Performance Bonus (90% vs 100%) de TODAS las ventas de ese mes.
// Los meses cierran al filo (ago-26: 53 contra objetivo 53), asi que una carpeta
// marcada de mas mueve plata. USUARIOS_SESION es una lista plana para TODO el
// doPost e incluye a marianom (vendedor) y vreyna (tesoreria), que no tienen
// nada que ver con patentamientos: por eso el permiso va por campo.
//
// Monica = mgerez. OJO: `megerez` es Mercedes Gerez (Mechi), otra persona.
const CAMPOS_PATENTAMIENTO = ['patentada_manual', 'dominio_manual'];
const PUEDEN_PATENTAR = ['mgerez', 'fngonzalez', 'fgonzalez', 'cgonzalez'];

// Usuario del pedido segun la FIRMA de la sesion (no lo que diga el body, que
// lo pone el cliente). '' = token de servidor o sesion invalida.
function _usuarioDe_(tok) {
  tok = String(tok || '').trim();
  if (!tok) return '';
  const srv = _appConfig_('gestion_server_token');
  if (srv && tok === srv) return '__server__';
  return String(verificarSesionTGA_(tok) || '').toLowerCase();
}

function saveAdmVenta(body) {
  const pv = String(body.preventa || '').trim();
  if (!pv) return { error: 'falta preventa' };
  const quien = _usuarioDe_(body.token);
  if (quien !== '__server__' && PUEDEN_PATENTAR.indexOf(quien) === -1) {
    const c = body.campos || {};
    for (const k of CAMPOS_PATENTAMIENTO) {
      if (c[k] !== undefined) return { error: 'el patentamiento lo carga administracion (Monica)' };
    }
  }
  const permitidos = ['mes_patentamiento', 'patenta', 'admin', 'tipo_carpeta', 'credito_liquidado', 'credito_liquidado_ts', 'fecha_liquidacion', 'reventa_particular', 'fecha_pago_vw', 'retiro_doc', 'patentada_manual', 'dominio_manual', 'notas', 'admin_apoyo', 'motivo_apoyo', 'etapas',
                      'prioridad_certificado', 'prioridad_nota', 'prioridad_ts', 'prioridad_por', 'prioridad_serie', 'prioridad_listo_ts', 'prioridad_listo_por'];
  const row = { preventa: pv, updated_at: new Date().toISOString(), updated_by: String(body.usuario || '') };
  const campos = body.campos || {};
  const guardados = {};
  for (const k of permitidos) if (campos[k] !== undefined) { row[k] = (campos[k] === '' ? null : campos[k]); guardados[k] = campos[k]; }
  const hh = { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' };
  const res = UrlFetchApp.fetch(SUPA_URL + '/adm_ventas?on_conflict=preventa', { method: 'post', headers: hh, payload: JSON.stringify(row), muteHttpExceptions: true });
  if (res.getResponseCode() >= 300) return { error: 'guardar falló: ' + res.getContentText().slice(0, 200) };
  // admventas: parche in-place (el cache queda caliente); patentamientos se
  // deriva de adm_ventas y es barato → ese sí se invalida y recalcula solo.
  try { _admCachePatch(pv, guardados); CacheService.getScriptCache().remove('patentamientos'); } catch (e) {}
  return { ok: true, preventa: pv };
}

// =======================================================================
// COMPRAS VW — reemplazo del Sheet de Valeria.
// Flujo: Valeria carga primero (serie/modelo/color/fc/neto/...). La unidad
// aparece en Oversoft 1-2 días después → detectamos por serie y mostramos el
// modelo de Oversoft para conciliar. Al tildar "conciliado", el nombre oficial
// pasa a ser el de Oversoft. Impuestos calculados (IVA por modelo + percep.).
// =======================================================================
function _ivaRateCompra(modelo) {
  const m = String(modelo || '').toUpperCase();
  // utilitarios → IVA 10,5%; autos → 21%
  return (m.indexOf('AMAROK') >= 0 || m.indexOf('SAVEIRO') >= 0) ? 0.105 : 0.21;
}
function _impuestosCompra(neto, modelo, row) {
  neto = Number(neto) || 0;
  const rate = (row && row.iva_rate != null && row.iva_rate !== '') ? Number(row.iva_rate) : _ivaRateCompra(modelo);
  const iva = neto * rate;
  const iibb = neto * 0.0005;       // Percepción IIBB 0,05%
  const iibbBsAs = neto * 0.0002;   // Percepción IIBB Bs As 0,02%
  const pIva = Number(row && row.percep_iva) || 0;
  const pEr = Number(row && row.percep_iibb_er) || 0;
  const impInt = Number(row && row.imp_internos) || 0;
  const r2 = function (n) { return Math.round(n * 100) / 100; };
  return {
    iva: r2(iva), ivaRate: rate, iibb: r2(iibb), iibbBsAs: r2(iibbBsAs),
    control: r2(neto + iva + iibb + iibbBsAs + pIva + pEr + impInt),
  };
}
function getComprasVW() {
  let rows = [];
  try { rows = _supaGet('/compras_vw?select=*&order=created_at.desc') || []; } catch (e) {}
  const h = { headers: { apikey: OVERSOFT_KEY, Authorization: 'Bearer ' + OVERSOFT_KEY }, muteHttpExceptions: true };
  const get = (path) => { const res = UrlFetchApp.fetch(OVERSOFT_URL + path, h); return (res.getResponseCode() < 300) ? JSON.parse(res.getContentText()) : []; };
  // Oversoft: unidades por serie (para detectar presencia + modelo/color/preventa)
  const series = rows.map(r => String(r.serie || '').trim()).filter(Boolean);
  const uni = {};
  for (let i = 0; i < series.length; i += 60) {
    const lote = series.slice(i, i + 60).map(s => '"' + s + '"').join(',');
    for (const u of get('/unidades?select=serie,modelo,color,fechaderecepcion,certificado,preventa&serie=in.(' + encodeURIComponent(lote) + ')')) uni[String(u.serie).trim()] = u;
  }
  // FC de COMPRA de VW → Tito (cta cte VW en detcash: origen CPOKM, comprobante
  // FC-...). referencia = serie. Si hay varias FC por serie, gana la de importe
  // más negativo (la factura principal; las NC quedan afuera por el like FC-).
  const fcVw = {};
  for (let i = 0; i < series.length; i += 60) {
    const lote = series.slice(i, i + 60).map(s => '"' + s + '"').join(',');
    for (const d of get('/detcash?origen=eq.CPOKM&comprobante=like.FC-*&select=referencia,comprobante,fecha,importe,sujetoretganan&referencia=in.(' + encodeURIComponent(lote) + ')')) {
      const s = String(d.referencia || '').trim();
      if (!s) continue;
      const imp = Number(d.importe) || 0;
      if (!fcVw[s] || imp < (fcVw[s].importe || 0)) fcVw[s] = { comprobante: String(d.comprobante || '').trim(), fecha: d.fecha ? String(d.fecha).slice(0, 10) : null, importe: imp, neto: Math.abs(Number(d.sujetoretganan) || 0) };
    }
  }
  // mapa de modelo (código → descripción) y color (id → descripción)
  const desc = {}; let off = 0;
  if (series.length) for (let i = 0; i < 12; i++) {
    const ch = get('/modelos?select=codigodecompra,descripcionoperativa&order=modeloid&limit=1000&offset=' + off);
    for (const m of ch) if (m.codigodecompra) desc[String(m.codigodecompra).trim()] = m.descripcionoperativa;
    if (ch.length < 1000) break; off += 1000;
  }
  const col = {};
  if (series.length) for (const c of get('/colores?select=colorid,descripcion&limit=2000')) col[c.colorid] = String(c.descripcion || '').trim();

  // Datos de la venta (Adm. ventas) por preventa: cliente, localidad, mes a
  // patentar y el cuadro financiero (qué se cobró / qué falta). Reusa getAdmVentas
  // VÍA CACHE ('admventas' se precalienta cada 10' en su propio trigger): llamarlo
  // directo eran otros ~40 urlfetch por corrida de comprasvw → cuota diaria.
  const admByPv = {};
  try {
    const adm = _cachedBig('admventas', CACHE_TTL_WARM, false, getAdmVentas);
    for (const v of (adm.ventas || [])) admByPv[v.preventa] = v;
  } catch (e) {}

  const out = rows.map(r => {
    const u = uni[String(r.serie || '').trim()];
    const enOversoft = !!u;
    const ovDesc = u ? (desc[String(u.modelo || '').trim()] || '') : '';   // nombre del catalogo; '' si el codigo de modelo no esta catalogado (ej MY nuevo)
    const modeloOversoft = u ? (ovDesc || String(u.modelo || '')) : '';
    const conc = (r.conciliado === true);
    // Oficial: si esta conciliada Y Oversoft resolvio el codigo a nombre real, ese; si el codigo
    // no esta en el catalogo (ej BZ4ET4/5URTT4 de MY nuevos), cae al nombre que cargo Valeria
    // en vez de mostrar el codigo crudo.
    const modeloOficial = (conc && ovDesc) ? ovDesc : (String(r.modelo_valeria || '') || modeloOversoft);
    const imp = _impuestosCompra(r.neto, modeloOficial, r);
    let estado = 'cargada';
    if (enOversoft && conc) estado = 'conciliada';
    else if (enOversoft) estado = 'sin_conciliar';
    const pvNum = u ? String(u.preventa || '').trim() : '';
    const av = pvNum ? admByPv[_normPv(pvNum)] : null;
    const pv = av ? {
      numero: pvNum,
      fechaPv: av.fechaPv || '',   // fecha de creacion de la preventa (Oversoft)
      cliente: av.cliente || '', localidad: av.localidad || '', vendedor: av.vendedor || '',
      mesPat: (av.manual && av.manual.mes_patentamiento) || '', fechaPat: av.fechaPatentamiento || '',
      tipo: av.tipo || '', financia: av.financia || '',
      cuadro: av.cuadro || [], totalPlan: av.totalPlan || 0, totalCobrado: av.totalCobrado || 0,
      falta: av.falta || 0, creditoCobrado: av.creditoCobrado || null,
    } : null;
    const colorOversoft = u ? (col[u.color] || '') : '';
    const fcOv = fcVw[String(r.serie || '').trim()] || null;
    return Object.assign({}, r, {
      enOversoft: enOversoft,
      modeloOversoft: modeloOversoft,
      colorOversoft: colorOversoft,
      // N° de factura de compra VW→Tito (de Oversoft, cta cte VW). Solo lectura.
      fcVw: fcOv ? fcOv.comprobante : '',
      fcVwFecha: fcOv ? fcOv.fecha : null,
      // Neto de la FC de VW en Oversoft (base imponible, sin IVA ni percepciones; trae
      // adentro los gastos VW de flete/adm./seguro). Lo usa la solapa Facturacion VW.
      fcVwNeto: fcOv && fcOv.neto > 0 ? fcOv.neto : null,
      fcVwTotal: fcOv ? Math.abs(fcOv.importe) : null,
      // color oficial: el de Oversoft cuando está conciliada; si no, el de VW.
      color: (conc && colorOversoft) ? colorOversoft : String(r.color || ''),
      preventaOversoft: pvNum,
      modeloOficial: modeloOficial,
      estado: estado,
      impaga: !String(r.fecha_pago_vw || '').trim(),   // sin fecha de pago a VW = impaga
      iva: imp.iva, ivaRate: imp.ivaRate, iibb: imp.iibb, iibbBsAs: imp.iibbBsAs, control: imp.control,
      pv: pv,
    });
  });
  return { compras: out, total: out.length, updatedAt: new Date().toISOString() };
}

// MIGRACIÓN una-vez (re-ejecutable, ignore-duplicates → no pisa lo que cargó
// Valeria): vuelca lo de la planilla de saldos (hoja "compras" del espejo) a
// compras_vw, SOLO desde 2026, con modelo+color de Oversoft por serie y
// conciliado=true (como si Valeria ya lo hubiese cargado y chequeado).
function migrarComprasVW() {
  const ss = SpreadsheetApp.openById('19hKf6VaOsjGlk9s-biZtql5AW0oIV8oBlfqYGEfMH8I');
  const sh = ss.getSheetByName('compras');
  if (!sh) return { error: 'no existe la hoja compras del espejo' };
  const range = sh.getRange(1, 1, sh.getLastRow(), Math.max(sh.getLastColumn(), 26));
  const display = range.getDisplayValues();
  const raw = range.getValues();
  let headerRow = -1;
  for (let i = 0; i < display.length; i++) { if (String(display[i][2] || '').toLowerCase().trim() === 'preventa') { headerRow = i; break; } }
  if (headerRow < 0) return { error: 'no encontré header (col C=preventa)' };
  const ESP = ['linea de credito floor plan', 'deuda floor plan', 'disponible floor plan', 'total disp real para pagar'];
  const items = [], seriesSet = {};
  for (let i = headerRow + 1; i < display.length; i++) {
    const d = display[i], r = raw[i];
    const modeloSheet = String(d[8] || '').trim();
    if (ESP.indexOf(modeloSheet.toLowerCase()) >= 0) continue;
    const serie = String(d[7] || '').trim().toUpperCase();
    if (!serie) continue;
    const mes = String(d[1] || '').trim();
    const mm = mes.match(/-(\d{2})\s*$/);
    if (!mm || Number(mm[1]) < 26) continue;           // solo 2026 en adelante
    items.push({
      serie: serie, mes: mes, modelo_sheet: modeloSheet, color_sheet: String(d[11] || '').trim(),
      fc_numero: String(d[9] || '').trim(), fecha_fc: String(d[12] || '').trim(),
      vence: String(d[13] || '').trim(), fecha_pago_vw: String(d[14] || '').trim(),
      fecha_certif: String(d[16] || '').trim(), importe_saldo: Number(r[10]) || 0, neto: Number(r[19]) || 0,
    });
    seriesSet[serie] = true;
  }
  // Oversoft: modelo (desc) + color (desc) por serie
  const h = { headers: { apikey: OVERSOFT_KEY, Authorization: 'Bearer ' + OVERSOFT_KEY }, muteHttpExceptions: true };
  const get = (path) => { const res = UrlFetchApp.fetch(OVERSOFT_URL + path, h); return (res.getResponseCode() < 300) ? JSON.parse(res.getContentText()) : []; };
  const series = Object.keys(seriesSet);
  const uni = {};
  for (let i = 0; i < series.length; i += 60) {
    const lote = series.slice(i, i + 60).map(s => '"' + s + '"').join(',');
    for (const u of get('/unidades?select=serie,modelo,color&serie=in.(' + encodeURIComponent(lote) + ')')) uni[String(u.serie).trim()] = u;
  }
  const desc = {}; let off = 0;
  for (let i = 0; i < 12; i++) { const ch = get('/modelos?select=codigodecompra,descripcionoperativa&order=modeloid&limit=1000&offset=' + off); for (const m of ch) if (m.codigodecompra) desc[String(m.codigodecompra).trim()] = m.descripcionoperativa; if (ch.length < 1000) break; off += 1000; }
  const col = {};
  for (const c of get('/colores?select=colorid,descripcion&limit=2000')) col[c.colorid] = String(c.descripcion || '').trim();
  const now = new Date().toISOString();
  const rows = items.map(it => {
    const u = uni[it.serie];
    const modeloOvs = u ? (desc[String(u.modelo || '').trim()] || '') : '';
    const colorOvs = u ? (col[u.color] || '') : '';
    return {
      serie: it.serie, mes: it.mes,
      modelo_valeria: modeloOvs || it.modelo_sheet, color: colorOvs || it.color_sheet,
      conciliado: !!u,
      fc_numero: it.fc_numero || null, fecha_fc: it.fecha_fc || null, vence: it.vence || null,
      fecha_pago_vw: it.fecha_pago_vw || null, fecha_certif: it.fecha_certif || null,
      importe_saldo: it.importe_saldo || null, neto: it.neto || null,
      updated_at: now, updated_by: 'migracion',
    };
  });
  const hh = { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY, 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates' };
  let insertados = 0;
  for (let i = 0; i < rows.length; i += 100) {
    const lote = rows.slice(i, i + 100);
    const res = UrlFetchApp.fetch(SUPA_URL + '/compras_vw?on_conflict=serie', { method: 'post', headers: hh, payload: JSON.stringify(lote), muteHttpExceptions: true });
    if (res.getResponseCode() >= 300) return { error: 'insert falló: ' + res.getContentText().slice(0, 300), insertados: insertados };
    insertados += lote.length;
  }
  try { _cacheDrop('comprasvw'); } catch (e) {}
  return { ok: true, candidatos: rows.length, conciliados: rows.filter(r => r.conciliado).length };
}
// Calendario VWFS PUNTUAL: fecha de factura → vencimiento en VWFS. NO es una
// fórmula (VW lo publica por lote en una circular; una factura más tarde puede
// vencer antes), por eso es un mapa fijo, acotado a las fechas que la circular
// difiere. Las fechas que la circular deja en "vencimiento habitual de 30 días"
// quedan FUERA a propósito: esas las carga Valeria a mano. Cuando carga una
// factura con una de estas fechas, el vence se autocompleta (si no lo puso ella).
// Clave y valor en ISO yyyy-mm-dd (que es como guarda el front desde el 17-jun).
const VWFS_VTO_PUNTUAL = {
  // jul-2026
  '2026-07-24': '2026-09-04', '2026-07-27': '2026-09-04', '2026-07-28': '2026-09-03',
  '2026-07-29': '2026-09-02', '2026-07-30': '2026-09-01', '2026-07-31': '2026-08-24',
  // ago-2026 — circular "Extensión de plazos de vencimiento" (facturas desde el 21/8).
  // El 28/8 NO está: ese día la circular parte por modelo (solo Polo Track MSI MST
  // BZ31T4 va al 01/10, el resto al habitual de 30 días) y el mapa es por fecha.
  '2026-08-21': '2026-10-01', '2026-08-24': '2026-10-01', '2026-08-25': '2026-09-30',
  '2026-08-31': '2026-09-23',
  // sep-2026 — esquema "día libre" que pasó el zonal el 15/9 (ANTES de la circular
  // oficial, pendiente OK de Ari): si la circular cambia algo, ajustar acá.
  '2026-09-18': '2026-11-03', '2026-09-25': '2026-11-02', '2026-09-28': '2026-11-02',
  '2026-09-30': '2026-10-23',
};
const _VWFS_MESAB = { ene: 1, feb: 2, mar: 3, abr: 4, may: 5, jun: 6, jul: 7, ago: 8, sep: 9, set: 9, oct: 10, nov: 11, dic: 12 };
// Normaliza la fecha de factura a ISO: ya viene "2026-08-21" del selector, pero
// las filas viejas guardan "21-ago" (sin año → 2026, toda la data migrada es 2026).
function _vwfsISO(v) {
  const s = String(v || '').trim().toLowerCase().replace(/\s+/g, '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const p = s.split('-');
  const d = parseInt(p[0], 10), m = _VWFS_MESAB[(p[1] || '').slice(0, 3)];
  if (!d || !m) return '';
  const y = p[2] ? (p[2].length === 2 ? 2000 + parseInt(p[2], 10) : parseInt(p[2], 10)) : 2026;
  const pad = n => (String(n).length < 2 ? '0' + n : String(n));
  return y + '-' + pad(m) + '-' + pad(d);
}
function _vwfsVtoPuntual(fechaFc) {
  const k = _vwfsISO(fechaFc);
  return (k && VWFS_VTO_PUNTUAL[k]) || null;
}
function saveCompraVW(body) {
  const serie = String(body.serie || '').trim().toUpperCase();
  if (!serie) return { error: 'falta serie' };
  const permitidos = ['mes', 'modelo_valeria', 'color', 'fc_numero', 'fecha_fc', 'vence', 'fecha_pago_vw', 'neto', 'percep_iva', 'percep_iibb_er', 'imp_internos', 'importe_saldo', 'fecha_certif', 'notas', 'conciliado', 'iva_rate', 'iva_monto', 'iibb_er', 'iibb_caba', 'iibb_bsas'];
  const numericos = ['neto', 'percep_iva', 'percep_iibb_er', 'imp_internos', 'importe_saldo', 'iva_rate', 'iva_monto', 'iibb_er', 'iibb_caba', 'iibb_bsas'];
  const row = { serie: serie, updated_at: new Date().toISOString(), updated_by: String(body.usuario || '') };
  const campos = body.campos || {};
  for (const k of permitidos) if (campos[k] !== undefined) {
    let v = campos[k];
    if (numericos.indexOf(k) >= 0) v = (v === '' || v === null) ? null : Number(v);
    else if (k === 'conciliado') v = (v === true || v === 'true' || v === 1);
    else v = (v === '' ? null : v);
    row[k] = v;
  }
  // Autocompletar el vencimiento VWFS cuando se está cargando la fecha de factura
  // (fecha_fc) de este lote puntual y no se pisó el vence a mano. Solo estas fechas.
  if (campos.fecha_fc !== undefined && (row.vence === undefined || row.vence === null || row.vence === '')) {
    const vtoAuto = _vwfsVtoPuntual(row.fecha_fc);
    if (vtoAuto) row.vence = vtoAuto;
  }
  const hh = { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' };
  const res = UrlFetchApp.fetch(SUPA_URL + '/compras_vw?on_conflict=serie', { method: 'post', headers: hh, payload: JSON.stringify(row), muteHttpExceptions: true });
  if (res.getResponseCode() >= 300) return { error: 'guardar falló: ' + res.getContentText().slice(0, 200) };
  try { _cacheDrop('comprasvw'); } catch (e) {}
  return { ok: true, serie: serie };
}
// "PATENTA DICIEMBRE", "Patenta en Nov", "OFERTA PATENTANDO MES DE NOVIEMBRE"
// → 'YYYY-MM' (el primer mes así desde la fecha de la preventa). '' si no dice.
function _mesPatentaComentario(com, desde) {
  const t = String(com || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const m = t.match(/PATENT[A-Z]*\s+(?:EN\s+|EL\s+)?(?:(?:EL\s+)?MES\s+DE\s+)?(ENE|FEB|MAR|ABR|MAY|JUN|JUL|AGO|SEP|SET|OCT|NOV|DIC)/);
  if (!m) return '';
  const idx = ['ENE','FEB','MAR','ABR','MAY','JUN','JUL','AGO','SEP','OCT','NOV','DIC'].indexOf(m[1] === 'SET' ? 'SEP' : m[1]) + 1;
  const d = String(desde || '').slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(d)) return '';
  let y = Number(d.slice(0, 4));
  if (idx < Number(d.slice(5, 7))) y++;
  return y + '-' + String(idx).padStart(2, '0');
}
// La fecha ISO, o el lunes siguiente si cae sábado/domingo.
function _habilDesde(iso) {
  const d = new Date(iso + 'T12:00:00');
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
  return _yyyyMmDd(d);
}

// FLUJO FINANCIERO: junta los cobros pendientes de las ventas vigentes
// (ingresos esperados, de getAdmVentas: cada concepto no cobrado con su vto) y
// los pagos pendientes a VW (egresos, de compras_vw impagas con su vence).
// El front agrupa por semana y arma la línea de tiempo.
//
// DOS CORRECCIONES sobre el cálculo ingenuo "todo concepto con saldo > 0":
//
// 1) NETEO POR PREVENTA. En Oversoft la nota de crédito se carga bajo el motivo
//    que quiera el administrativo, no necesariamente el que tenía la deuda. La
//    PV 7904/1 (ene-26) es el caso testigo: CANCOKM quedó +4.000.000 y la NC de
//    -4.000.000 entró como VTGTS/GASTADM. Sumando solo los conceptos positivos
//    aparecía un cobro fantasma de $4M en la semana del 26/01 de una preventa
//    saldada al peso. Se netea SOLO dentro de la misma preventa (mismo cliente,
//    misma operación): cruzar preventas sería peor, un cliente que pagó de más
//    no cancela la deuda de otro. El descuento se imputa de la deuda más vieja
//    a la más nueva.
//
// 2) REPROYECCIÓN A LA ENTREGA. El vencimiento de detcash se carga al hacer la
//    preventa y nadie lo mueve cuando la entrega se corre. La PV 8029/1 tenía
//    $61,5M colgados en junio con la unidad facturada, sin entregar y con
//    entrega programada para el 06/08. Regla: si el vto ya pasó, la unidad NO
//    está entregada y hay entrega programada posterior, el cobro se proyecta a
//    esa fecha. Queda `fechaOrig`/`reproyectado` para poder mostrarlo.
//
// 3) EL CRÉDITO SE COBRA AL PATENTAR (Fer, 24-11-2026). VW Credit y los bancos
//    liquidan cuando la unidad se patenta, no en el vto de la preventa. La PV
//    8210/1 tenía el crédito pactado al 27/11 con "OFERTA SOLO PATENTANDO
//    DICIEMBRE" en el comentario. Queda `porPatente` para mostrarlo.
function getFlujoFinanciero() {
  const ingresos = [];
  const hoy = _yyyyMmDd(new Date());
  try {
    const adm = getAdmVentas();
    for (const v of (adm.ventas || [])) {
      // saldos por concepto: positivos = deuda, negativos = NC/cobro de más
      const pos = [], negs = [];
      for (const c of (v.cuadro || [])) {
        const saldo = Math.round(((c.plan || 0) - (c.cobrado || 0)));
        if (saldo > 1) pos.push({ vto: c.vto || '', monto: saldo, concepto: c.concepto || '', credito: !!_finInfo(c.motivo) });
        else if (saldo < -1) negs.push(-saldo);
      }
      if (!pos.length) continue;
      // (1) neteo intra-preventa, de la deuda más vieja a la más nueva
      let credito = 0;
      for (let i = 0; i < negs.length; i++) credito += negs[i];
      pos.sort(function (a, b) { return (a.vto || '9999').localeCompare(b.vto || '9999'); });
      for (let i = 0; i < pos.length && credito > 0; i++) {
        const usa = Math.min(credito, pos[i].monto);
        pos[i].monto -= usa;
        credito -= usa;
      }
      // (2) reproyección al día de entrega si el vto quedó viejo
      for (let i = 0; i < pos.length; i++) {
        const p = pos[i];
        if (p.monto <= 1) continue;
        let fecha = p.vto, reproy = false;
        if (fecha && fecha < hoy && !v.entregada && v.entregaFecha && v.entregaFecha > fecha) {
          fecha = v.entregaFecha;
          reproy = true;
        }
        // (3) el CRÉDITO (VW Credit, bancos) se liquida al patentar, no en el vto
        // de la preventa (Fer, 24-11-2026). Medido: 189 VW Credit cobrados con
        // mediana 0 días contra el patentamiento. Si ya está patentada, esa fecha;
        // si no y el comentario dice "patenta <mes>" posterior al vto pactado, el
        // 10 de ese mes (de 58 financiadas que pasaron de mes, solo 4 patentaron
        // del 1 al 3 y el grueso del 4 al 15).
        let porPatente = '';
        if (p.credito) {
          if (v.fechaPatentamiento) {
            if (!fecha || v.fechaPatentamiento > fecha) { fecha = v.fechaPatentamiento; porPatente = 'patentada'; }
          } else {
            const mp = _mesPatentaComentario(v.comentario, v.fechaPv || p.vto);
            if (mp && mp > String(fecha || '').slice(0, 7)) { fecha = _habilDesde(mp + '-10'); porPatente = 'patenta ' + mp; }
          }
        }
        ingresos.push({
          fecha: fecha, fechaOrig: p.vto, reproyectado: reproy, porPatente: porPatente,
          vencido: !!(fecha && fecha < hoy),
          monto: p.monto, pv: v.preventa, cliente: v.cliente || '', localidad: v.localidad || '',
          concepto: p.concepto, modelo: v.modelo || '',
          tipo: v.tipo || '', especial: !!v.especial, entregada: !!v.entregada,
        });
      }
    }
  } catch (e) {}
  const egresos = [];
  try {
    const rows = _supaGet('/compras_vw?select=serie,vence,fecha_pago_vw,importe_saldo,modelo_valeria,mes') || [];
    for (const r of rows) {
      const impaga = !String(r.fecha_pago_vw || '').trim();
      const monto = Number(r.importe_saldo) || 0;
      if (impaga && monto > 0) egresos.push({ vence: String(r.vence || ''), monto: monto, serie: r.serie, modelo: r.modelo_valeria || '', mes: r.mes || '' });
    }
  } catch (e) {}
  return { ingresos: ingresos, egresos: egresos, updatedAt: new Date().toISOString() };
}

function delCompraVW(body) {
  const serie = String(body.serie || '').trim().toUpperCase();
  if (!serie) return { error: 'falta serie' };
  const hh = { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY };
  const res = UrlFetchApp.fetch(SUPA_URL + '/compras_vw?serie=eq.' + encodeURIComponent(serie), { method: 'delete', headers: hh, muteHttpExceptions: true });
  if (res.getResponseCode() >= 300) return { error: 'borrar falló: ' + res.getContentText().slice(0, 200) };
  try { _cacheDrop('comprasvw'); } catch (e) {}
  return { ok: true, serie: serie };
}

// =======================================================================
// SNAPSHOT MENSUAL DE LA BT → Supabase (precios_lista + incentivos)
// =======================================================================
// Para que nunca más se pierda la economía de un mes cuando "Actual BT" se
// pisa con la lista nueva (como pasó con mayo). Corre a diario por trigger
// (snapshotBTDiario): si el mes corriente ya tiene BT en Supabase no hace
// nada; si falta, copia la "Actual BT" vigente. Escribe con la service key
// guardada en Script Properties (SUPA_SERVICE — NO está en el repo público;
// se carga a mano en Configuración del proyecto → Propiedades de la secuencia de comandos).
// SYNC idempotente del mes: inserta lo que falta y ACTUALIZA lo que cambió,
// pero solo filas de origen snapshot — lo cargado curado desde circulares no
// se toca nunca (si difiere, se reporta en difCurados). Así, si "Actual BT"
// se actualiza a mitad de mes (lista nueva, fe de erratas), el histórico se
// corrige solo en la próxima corrida.
const SNAPSHOT_ORIGEN = 'snapshot Actual BT';
function snapshotBTMensual(mesOverride, hojaOverride, dryRun, force) {
  // APAGADO (19-jun): el esqueleto de precios se carga/edita en el PORTAL
  // (solapa Precios → precios_lista). El sync automático desde "Actual BT" queda
  // neutralizado para que el Sheet NUNCA pise lo cargado en el portal. Las
  // llamadas automáticas (trigger diario + hook del motor) NO pasan `force` y
  // salen acá. Para correrlo a mano (carga puntual / preview dry) está
  // tipo=snapshotbt, que pasa force=true.
  if (!force) return { ok: true, apagado: true, nota: 'Sync BT->Supabase apagado: los precios se cargan en el portal (solapa Precios).' };
  const mes = mesOverride || _yyyyMm(new Date());
  const svc = PropertiesService.getScriptProperties().getProperty('SUPA_SERVICE');
  if (!svc) return { error: 'falta SUPA_SERVICE en Script Properties (Configuración del proyecto)' };
  const hW = { apikey: svc, Authorization: 'Bearer ' + svc, 'Content-Type': 'application/json', Prefer: 'return=minimal' };
  const dif = (a, b) => Math.abs((Number(a) || 0) - (Number(b) || 0)) > 0.5;

  const cat = _supaGet('/catalogo_modelos?select=codigo,nombre_corto,nombre_bt&activo=eq.true');
  const byNorm = {};
  for (const c of cat) {
    if (c.nombre_corto) byNorm[_ntrim(c.nombre_corto)] = c;
    if (c.nombre_bt)    byNorm[_ntrim(c.nombre_bt)]    = c;
  }

  // Estado actual del mes en Supabase
  const precExist = {};   // nombre_corto → {lista, costo}
  for (const p of _supaGet('/precios_lista?select=modelo,precio_lista,costo_concesionario&mes=eq.' + mes)) {
    precExist[p.modelo] = p;
  }
  // lista_num es NOT NULL y único por (lista_num, modelo). Para un mes nuevo el
  // snapshot no conoce el número de lista VW real, así que usa uno sintético
  // derivado del mes (202607 = julio 2026): nunca colisiona con las listas
  // reales (~890) y se distingue que vino del snapshot. Si después se quiere
  // el número oficial, es un UPDATE de esa columna.
  const listaNum = parseInt(mes.replace('-', ''), 10);
  const incExist = {};    // nombre_corto|tipo → {civa, esSnapshot}
  for (const r of _supaGet('/incentivos?select=nombre_corto,tipo,monto_civa,circular&mes=eq.' + mes)) {
    incExist[r.nombre_corto + '|' + r.tipo] = { civa: Number(r.monto_civa) || 0, esSnapshot: String(r.circular || '').indexOf('snapshot') === 0 };
  }

  // "Actual BT": fila 2 header, datos desde 3. Cols (0-based, validadas contra
  // Supabase junio): 1 modelo · 2 lista · 20 cc s/iva · 21 cc c/iva · 23 cupo ·
  // 24 táctico · 25 whosale · 26 adic1 · 27 adic2 · 37 costo rep (AL).
  const hojaBT = (typeof hojaOverride === 'string' && hojaOverride) ? hojaOverride : 'Actual BT';
  const sh = SpreadsheetApp.openById(MADRE_ID).getSheetByName(hojaBT);
  if (!sh) return { error: 'no encontré la pestaña ' + hojaBT + ' en la madre' };
  const data = sh.getRange(3, 1, sh.getLastRow() - 2, 38).getValues();
  const r2 = (x) => Math.round((Number(x) || 0) * 100) / 100;

  const precNuevos = [], incNuevos = [], sinMatch = [], difCurados = [];
  let precPatch = 0, incPatch = 0;
  const patch = (path, body) => {
    if (dryRun) return true;   // dry-run: no escribe
    const res = UrlFetchApp.fetch(SUPA_URL + path, { method: 'patch', headers: hW, payload: JSON.stringify(body), muteHttpExceptions: true });
    return res.getResponseCode() < 300;
  };

  for (const r of data) {
    const modelo = String(r[1] || '').trim();
    if (!modelo) continue;
    const c = byNorm[_ntrim(modelo)];
    if (!c) { sinMatch.push(modelo); continue; }
    const lista = Number(r[2]) || 0;
    if (lista <= 0) continue;

    // --- precios_lista: insertar faltante / actualizar si cambió ---
    const costo = r2(r[37]);
    const pe = precExist[c.nombre_corto];
    if (!pe) {
      precNuevos.push({ mes: mes, codigo: c.codigo, modelo: c.nombre_corto, precio_lista: lista, costo_concesionario: costo, lista_num: listaNum });
    } else if (dif(pe.precio_lista, lista) || dif(pe.costo_concesionario, costo)) {
      if (patch('/precios_lista?mes=eq.' + mes + '&modelo=eq.' + encodeURIComponent(c.nombre_corto),
                { precio_lista: lista, costo_concesionario: costo })) precPatch++;
    }

    // --- incentivos: insertar faltante / actualizar solo origen snapshot ---
    // performance lleva su s/iva real (col U); el resto sigue la convención de
    // la tabla (siva = civa/1,21, igual que las cargas de circulares).
    const tipos = { performance: [r[21], r[20]], cupo: [r[23], null], tactico: [r[24], null], whosale: [r[25], null], adicional1: [r[26], null], adicional2: [r[27], null] };
    for (const t in tipos) {
      const civa = r2(tipos[t][0]);
      if (civa <= 0) continue;
      const ex = incExist[c.nombre_corto + '|' + t];
      if (!ex) {
        incNuevos.push({ mes: mes, codigo: c.codigo, nombre_corto: c.nombre_corto, tipo: t,
                         monto_civa: civa, monto_siva: tipos[t][1] !== null ? r2(tipos[t][1]) : r2(civa / 1.21),
                         condicion: null, circular: SNAPSHOT_ORIGEN });
      } else if (dif(ex.civa, civa)) {
        if (ex.esSnapshot) {
          if (patch('/incentivos?mes=eq.' + mes + '&nombre_corto=eq.' + encodeURIComponent(c.nombre_corto) + '&tipo=eq.' + t,
                    { monto_civa: civa, monto_siva: tipos[t][1] !== null ? r2(tipos[t][1]) : r2(civa / 1.21) })) incPatch++;
        } else {
          difCurados.push(c.nombre_corto + ' ' + t + ': BT=' + civa + ' vs cargado=' + ex.civa);
        }
      }
    }
  }

  const out = { mes: mes, hoja: hojaBT, dryRun: !!dryRun, preciosNuevos: precNuevos.length, preciosActualizados: precPatch,
                incNuevos: incNuevos.length, incActualizados: incPatch,
                difCurados: difCurados, sinMatch: sinMatch,
                incNuevosDetalle: incNuevos.map(x => x.nombre_corto + ' | ' + x.tipo + ' = ' + x.monto_civa) };
  if (dryRun) return out;   // preview: no escribe nada
  if (precNuevos.length) {
    const res = UrlFetchApp.fetch(SUPA_URL + '/precios_lista', { method: 'post', headers: hW, payload: JSON.stringify(precNuevos), muteHttpExceptions: true });
    if (res.getResponseCode() >= 300) return { error: 'insert precios_lista falló: ' + res.getContentText().slice(0, 300), parcial: out };
  }
  if (incNuevos.length) {
    const res = UrlFetchApp.fetch(SUPA_URL + '/incentivos', { method: 'post', headers: hW, payload: JSON.stringify(incNuevos), muteHttpExceptions: true });
    if (res.getResponseCode() >= 300) return { error: 'insert incentivos falló: ' + res.getContentText().slice(0, 300), parcial: out };
  }
  return out;
}

// Handler del trigger diario (instalado vía doPost acción instalartriggersnapshot).
function snapshotBTDiario() {
  const r = snapshotBTMensual(null, false);
  console.log('snapshotBTDiario:', JSON.stringify(r));
}

function _instalarTriggerSnapshot() {
  const ya = ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'snapshotBTDiario');
  if (ya) return { ok: true, yaExistia: true };
  ScriptApp.newTrigger('snapshotBTDiario').timeBased().everyDays(1).atHour(7).create();
  return { ok: true, creado: true };
}

// Precios de la competencia desde SUPABASE (tabla competencia_precios, que llena
// el scraper de portal-precios: ElCeroKm + Espasa). Reemplaza la lectura de la
// hoja "Resumen Competencia 2" (verificado 19-jun: 47/47 modelos matchean y los
// valores de ElCeroKm son idénticos). Clave por _ntrim(modelo_tga); el motor
// busca por _ntrim(nombre_bt)/_ntrim(nombre_corto).
function _readCompetencia() {
  const out = { porModelo: {}, actualizado: null };
  try {
    for (const r of _supaGet('/competencia_precios?select=modelo_tga,fuente,precio,updated_at')) {
      const k = _ntrim(r.modelo_tga);
      if (!k) continue;
      if (!out.porModelo[k]) out.porModelo[k] = { el0km: 0, espasaFyf: 0 };
      const p = Number(r.precio) || 0;
      if (r.fuente === 'elcerokm') out.porModelo[k].el0km = p;
      else if (r.fuente === 'espasa') out.porModelo[k].espasaFyf = p;
      if (r.updated_at && (!out.actualizado || r.updated_at > out.actualizado)) out.actualizado = r.updated_at;
    }
  } catch (e) {}
  for (const k in out.porModelo) {
    if (!out.porModelo[k].el0km && !out.porModelo[k].espasaFyf) delete out.porModelo[k];
  }
  return out;
}

// Stock por UNIDAD individual (chasis), enriquecido con nombre BT del modelo,
// nombre de color y antigüedad en días. Lo consume el portal (precios.titogonzalez.online)
// para fijar un PRECIO ESPECIAL por unidad (autos de mucha antigüedad) en /precios y
// que el vendedor lo elija por chasis en el presupuesto. Mismo mapeo
// código→trim→nombre_bt que el motor, así el portal agrupa por norm(modelo).
function getStockUnidades() {
  const cat = _supaGet('/catalogo_modelos?select=codigo,nombre_corto,nombre_bt,familia&activo=eq.true');
  const catByNorm = {};   // norm(desc operativa | nombre_bt | nombre_corto) → nombre_corto
  const btByNc = {};      // nombre_corto → nombre_bt
  // código base (sin sufijo MY/año) → nombre_corto — fallback para MY nuevos, SOLO
  // si ese base identifica UN producto: CH24K3 es Nivus Highline Y Outfit, AGDD8A
  // es Amarok Extreme/Hero/Black Style… adivinar le cambia el precio al vendedor.
  const catByBase = {};
  for (const c of cat) {
    if (c.nombre_corto) { catByNorm[_ntrim(c.nombre_corto)] = c.nombre_corto; btByNc[c.nombre_corto] = c.nombre_bt || c.nombre_corto; }
    if (c.nombre_bt)    catByNorm[_ntrim(c.nombre_bt)] = c.nombre_corto;
    if (c.codigo && c.nombre_corto) {
      const b = _baseCod(c.codigo);
      if (!(b in catByBase)) catByBase[b] = c.nombre_corto;
      else if (catByBase[b] !== c.nombre_corto) catByBase[b] = null;   // ambiguo
    }
  }
  const descChasis = _descPorChasis();
  const h = { headers: { apikey: OVERSOFT_KEY, Authorization: 'Bearer ' + OVERSOFT_KEY }, muteHttpExceptions: true };
  // descripción operativa por código de compra (paginado, igual que _oversoftMotorData)
  const desc = {};
  let off = 0;
  for (let i = 0; i < 12; i++) {
    const res = UrlFetchApp.fetch(OVERSOFT_URL + '/modelos?select=codigodecompra,descripcionoperativa&order=modeloid&limit=1000&offset=' + off, h);
    if (res.getResponseCode() >= 300) break;
    const ch = JSON.parse(res.getContentText());
    for (const m of ch) if (m.codigodecompra) desc[String(m.codigodecompra).trim()] = m.descripcionoperativa;
    if (ch.length < 1000) break;
    off += 1000;
  }
  // colorid → descripción
  const colorDe = {};
  try {
    const resC = UrlFetchApp.fetch(OVERSOFT_URL + '/colores?select=colorid,descripcion&limit=2000', h);
    if (resC.getResponseCode() < 300) for (const c of JSON.parse(resC.getContentText())) colorDe[String(c.colorid)] = String(c.descripcion || '').trim();
  } catch (e) {}
  // unidades en stock: no entregadas, no asignadas, sin preventa (mismas que el stock del motor)
  const resU = UrlFetchApp.fetch(OVERSOFT_URL + '/unidades?select=serie,modelo,color,fechadepedido,fechaderecepcion&entregada=eq.false&asignada=eq.false&preventa=eq.&limit=3000', h);
  const us = (resU.getResponseCode() < 300) ? JSON.parse(resU.getContentText()) : [];
  const hoy = new Date();
  const out = [];
  for (const u of us) {
    const d = desc[String(u.modelo || '').trim()];
    // 1º descripción operativa de Oversoft; 2º si el MY es tan nuevo que Oversoft
    // todavía no lo describió, la descripción real del chasis (factura VW / reparto)
    // — es lo único que desambigua los códigos base compartidos; 3º código base,
    // solo si es único (ej "5URTT4 MY27" → "5URTT4"). Misma cadena que el motor.
    const dc = descChasis[String(u.serie || '').trim().toUpperCase()];
    const nc = (d ? _ncFix(u.modelo, catByNorm[_ntrim(d)] || null, catByNorm) : null)
            || (dc ? (catByNorm[_ntrimDesc(dc)] || null) : null)
            || (catByBase[_baseCod(u.modelo)] || null);
    const fc = u.fechadepedido ? String(u.fechadepedido).slice(0, 10)
             : (u.fechaderecepcion ? String(u.fechaderecepcion).slice(0, 10) : null);
    let antig = null;
    if (fc) { const t = new Date(fc + 'T00:00:00'); if (!isNaN(t.getTime())) antig = Math.max(0, Math.floor((hoy - t) / 86400000)); }
    out.push({
      serie:       String(u.serie || '').trim(),
      modelo:      nc ? btByNc[nc] : (d || ('código ' + u.modelo)),  // nombre BT (igual que el motor) o desc cruda si no cataloga
      nombreCorto: nc,
      color:       colorDe[String(u.color)] || ('color ' + u.color),
      antigDias:   antig,
      fechaCompra: fc,
      catalogado:  !!nc,
    });
  }
  out.sort((a, b) => (b.antigDias || 0) - (a.antigDias || 0));
  return { unidades: out, total: out.length, updatedAt: new Date().toISOString() };
}

// =======================================================================
// ANÁLISIS DE STOCK — por modelo y, dentro de cada uno, por color; con la
// rotación de los ÚLTIMOS 4 MESES COMPLETOS (excluye el mes en curso, que es
// parcial; MISMA ventana que Reparto y el portal /precios) y los "meses de
// stock" estimados:
//     meses de stock = stock actual / (ventas 4 meses / 4)
// < 1 mes  ⇒ se vende rápido, riesgo de quiebre / reponer.
// > 6 meses ⇒ sobrestock / rota lento.  Sin ventas ⇒ stock parado.
// Además, ROTACIÓN REAL por modelo/color: días promedio que tardó en venderse
// cada unidad cuando efectivamente estuvo en stock (ver _diasEnVenta).
// Todo genuino desde Oversoft (stock por trim+color; preventas 0km no anuladas).
// =======================================================================
function getAnalisisStock() {
  const h = { headers: { apikey: OVERSOFT_KEY, Authorization: 'Bearer ' + OVERSOFT_KEY }, muteHttpExceptions: true };

  // catálogo: norm(corto|bt) → nombre_corto ; nombre_corto → bt/familia/orden
  const cat = _supaGet('/catalogo_modelos?select=codigo,nombre_corto,nombre_bt,familia&activo=eq.true&order=orden.asc.nullslast,nombre_corto.asc');
  const catByNorm = {}; const btByNc = {}; const famByNc = {}; const ordenNc = [];
  for (const c of cat) {
    if (c.nombre_corto) {
      catByNorm[_ntrim(c.nombre_corto)] = c.nombre_corto;
      btByNc[c.nombre_corto] = c.nombre_bt || c.nombre_corto;
      famByNc[c.nombre_corto] = c.familia || '';
      ordenNc.push(c.nombre_corto);
    }
    if (c.nombre_bt) catByNorm[_ntrim(c.nombre_bt)] = c.nombre_corto;
  }

  // descripción operativa por código de compra (paginado, igual que el motor)
  const desc = {};
  let off = 0;
  for (let i = 0; i < 12; i++) {
    const res = UrlFetchApp.fetch(OVERSOFT_URL + '/modelos?select=codigodecompra,descripcionoperativa&order=modeloid&limit=1000&offset=' + off, h);
    if (res.getResponseCode() >= 300) break;
    const ch = JSON.parse(res.getContentText());
    for (const m of ch) if (m.codigodecompra) desc[String(m.codigodecompra).trim()] = m.descripcionoperativa;
    if (ch.length < 1000) break;
    off += 1000;
  }
  const ncDe = (codFull) => { const d = desc[String(codFull || '').trim()]; return d ? _ncFix(codFull, catByNorm[_ntrim(d)] || null, catByNorm) : null; };

  // colorid → descripción
  const colorDe = {};
  try {
    const resC = UrlFetchApp.fetch(OVERSOFT_URL + '/colores?select=colorid,descripcion&limit=2000', h);
    if (resC.getResponseCode() < 300) for (const c of JSON.parse(resC.getContentText())) colorDe[String(c.colorid)] = String(c.descripcion || '').trim();
  } catch (e) {}

  // STOCK actual por trim + color (no entregada, no asignada, sin preventa)
  const resU = UrlFetchApp.fetch(OVERSOFT_URL + '/unidades?select=modelo,color&entregada=eq.false&asignada=eq.false&preventa=eq.&limit=3000', h);
  const us = (resU.getResponseCode() < 300) ? JSON.parse(resU.getContentText()) : [];
  const stockNc = {}; const stockColorNc = {}; let stockTotal = 0; let stockSinCat = 0;
  for (const u of us) {
    stockTotal++;
    const nc = ncDe(u.modelo);
    if (!nc) { stockSinCat++; continue; }
    stockNc[nc] = (stockNc[nc] || 0) + 1;
    const col = colorDe[String(u.color)] || ('color ' + u.color);
    if (!stockColorNc[nc]) stockColorNc[nc] = {};
    stockColorNc[nc][col] = (stockColorNc[nc][col] || 0) + 1;
  }

  // VENTAS de los últimos 4 meses COMPLETOS (excluye el mes en curso, parcial).
  const hoy = new Date();
  const finExcl = new Date(hoy.getFullYear(), hoy.getMonth(), 1);     // 1° del mes actual
  const ini     = new Date(hoy.getFullYear(), hoy.getMonth() - 4, 1); // 1° de 4 meses atrás
  const iso = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-01';
  const refMeses = [];
  for (let i = 4; i >= 1; i--) { const d = new Date(hoy.getFullYear(), hoy.getMonth() - i, 1); refMeses.push(d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')); }
  const res3 = UrlFetchApp.fetch(OVERSOFT_URL + '/preventas?select=modelo,fecha,unidadid&anulada=not.is.true&tipopv=eq.O&fecha=gte.' + iso(ini) + '&fecha=lt.' + iso(finExcl) + '&limit=8000', h);
  const pvs = (res3.getResponseCode() < 300) ? JSON.parse(res3.getContentText()) : [];

  // color de las unidades vendidas (ya no están en stock): unidadid → color, en lotes de 100
  const uidSet = {};
  for (const pv of pvs) if (pv.unidadid) uidSet[pv.unidadid] = true;
  const uids = Object.keys(uidSet);
  const colorDeUid = {};
  for (let i = 0; i < uids.length; i += 100) {
    try {
      const resUU = UrlFetchApp.fetch(OVERSOFT_URL + '/unidades?select=unidadid,color&unidadid=in.(' + uids.slice(i, i + 100).join(',') + ')', h);
      if (resUU.getResponseCode() < 300) for (const u of JSON.parse(resUU.getContentText())) colorDeUid[u.unidadid] = colorDe[String(u.color)] || ('color ' + u.color);
    } catch (e) {}
  }

  const ventasNc = {};       // nc → mes → cant
  const ventasColorNc = {};  // nc → color → mes → cant
  let ventasTotal = 0, ventasSinCat = 0;
  for (const pv of pvs) {
    if (!pv.fecha) continue;
    const mk = String(pv.fecha).slice(0, 7);
    if (refMeses.indexOf(mk) < 0) continue;   // por las dudas, solo meses de referencia
    ventasTotal++;
    const nc = ncDe(pv.modelo);
    if (!nc) { ventasSinCat++; continue; }
    if (!ventasNc[nc]) ventasNc[nc] = {};
    ventasNc[nc][mk] = (ventasNc[nc][mk] || 0) + 1;
    const colNom = pv.unidadid ? (colorDeUid[pv.unidadid] || '(sin color)') : '(sin color)';
    if (!ventasColorNc[nc]) ventasColorNc[nc] = {};
    if (!ventasColorNc[nc][colNom]) ventasColorNc[nc][colNom] = {};
    ventasColorNc[nc][colNom][mk] = (ventasColorNc[nc][colNom][mk] || 0) + 1;
  }

  const N = refMeses.length;   // 4
  const sumMes = (vpm) => { let s = 0; for (const m of refMeses) s += Number((vpm || {})[m]) || 0; return s; };

  // ROTACIÓN REAL: días en venderse por modelo/color (ventana propia: 12 meses)
  let diasVentaNc = {};
  try { diasVentaNc = _diasEnVenta(ncDe, colorDe, h); } catch (e) {}

  // STOCK VIRTUAL: las compradas a VW que todavia NO estan en Oversoft cuentan
  // como stock para este analisis (para la rotacion y los meses de stock). No
  // afecta a vendedores ni a Stock/Stock. Ver _stockVirtualCompras().
  try {
    const virt = _stockVirtualCompras();
    Object.keys(virt.byNc).forEach((nc) => {
      stockNc[nc] = (stockNc[nc] || 0) + virt.byNc[nc];
      stockTotal += virt.byNc[nc];
      if (!stockColorNc[nc]) stockColorNc[nc] = {};
      const cmap = virt.colorByNc[nc] || {};
      Object.keys(cmap).forEach((cn) => {
        const key = _stockColKey(stockColorNc[nc], cn) || cn;
        stockColorNc[nc][key] = (stockColorNc[nc][key] || 0) + cmap[cn];
      });
    });
  } catch (e) {}

  // armar salida: todos los modelos con stock o ventas en la ventana
  const ncs = {};
  Object.keys(stockNc).forEach((k) => ncs[k] = 1);
  Object.keys(ventasNc).forEach((k) => ncs[k] = 1);
  const items = [];
  for (const nc of Object.keys(ncs)) {
    const stock = stockNc[nc] || 0;
    const vpm = ventasNc[nc] || {};
    const v4 = sumMes(vpm);
    const vMes = v4 / N;
    const dv = diasVentaNc[nc] || null;
    // colores del modelo (con stock y/o ventas)
    const colNames = {};
    Object.keys(stockColorNc[nc] || {}).forEach((c) => colNames[c] = 1);
    Object.keys(ventasColorNc[nc] || {}).forEach((c) => colNames[c] = 1);
    if (dv) Object.keys(dv.colores || {}).forEach((c) => colNames[c] = 1);
    const colores = Object.keys(colNames).map((col) => {
      const cstk = (stockColorNc[nc] || {})[col] || 0;
      const cvpm = (ventasColorNc[nc] || {})[col] || {};
      const cv4 = sumMes(cvpm);
      const cvMes = cv4 / N;
      const cdv = (dv && dv.colores && dv.colores[col]) || null;
      return { color: col, stock: cstk, venta4m: cv4, ventaMes: cvMes, mesesStock: cvMes > 0 ? cstk / cvMes : null, ventasPorMes: cvpm,
               diasVenta: cdv ? cdv.diasProm : null, diasVentaN: cdv ? cdv.n : 0,
               diasLentoN: (cdv && cdv.lentoN) || 0, diasLentoMax: (cdv && cdv.lentoMax) || 0 };
    }).sort((a, b) => b.stock - a.stock || b.venta4m - a.venta4m || a.color.localeCompare(b.color));
    items.push({
      nombreCorto: nc, modelo: btByNc[nc] || nc, familia: famByNc[nc] || '',
      stock: stock, venta4m: v4, ventaMes: vMes, mesesStock: vMes > 0 ? stock / vMes : null,
      ventasPorMes: vpm, colores: colores,
      diasVenta: dv ? dv.diasProm : null, diasVentaN: dv ? dv.n : 0,
      diasLentoN: (dv && dv.lentoN) || 0, diasLentoMax: (dv && dv.lentoMax) || 0,
      orden: ordenNc.indexOf(nc),
    });
  }
  // orden por catálogo; los sin catálogo, al final por stock
  items.sort((a, b) => {
    const ao = a.orden < 0 ? 1e9 : a.orden, bo = b.orden < 0 ? 1e9 : b.orden;
    return ao - bo || (b.stock - a.stock);
  });

  return {
    meses: refMeses, items: items,
    stockTotal: stockTotal, stockCatalogado: stockTotal - stockSinCat, stockSinCatalogo: stockSinCat,
    ventasTotal: ventasTotal, ventasSinCatalogo: ventasSinCat,
    updatedAt: new Date().toISOString(),
  };
}

function getBaratitoMotor() {
  // Red de seguridad del histórico de BT: una vez cada ~6 h (con que alguien
  // abra Baratito alcanza) sincroniza la "Actual BT" del mes a Supabase.
  // No necesita trigger instalado (el web app no tiene permiso para crearlos).
  try {
    const c6 = CacheService.getScriptCache();
    if (!c6.get('snapbt_check')) {
      c6.put('snapbt_check', '1', 21600);
      snapshotBTMensual(null);
    }
  } catch (e) {}

  const mesActual = _yyyyMm(new Date());
  // 1) precios de TODOS los meses cargados (tabla chica) → BT por mes para
  //    valuar cada venta con la BT de su mes; el mes vigente alimenta la tabla.
  const btPorMes = {};   // mes → nc → {lista, costo}
  for (const p of _supaGet('/precios_lista?select=mes,codigo,modelo,precio_lista,costo_concesionario')) {
    if (!btPorMes[p.mes]) btPorMes[p.mes] = {};
    btPorMes[p.mes][p.modelo] = p;
  }
  const mesesBt = Object.keys(btPorMes).sort();
  if (!mesesBt.length) return { error: 'sin precios_lista cargados' };
  // Mes de trabajo = el ULTIMO mes cargado en precios_lista, NO el del calendario
  // (pedido de Fer 29-sep-2026). Apenas llega la circular del mes que viene, todo
  // lo que se vende ya patenta en ese mes, asi que el motor tiene que proyectar
  // con ESAS condiciones. Antes se quedaba en el mes corriente hasta el dia 1 y,
  // por ejemplo, el Polo Robust -que estrena incentivo en la circular 109/26 de
  // octubre- aparecia sin ningun incentivo hasta el 1/10.
  // OJO: esto es solo la PROYECCION. Las ventas ya hechas se siguen valuando con
  // la lista/incentivos de SU mes (btPorMes[vd.mes]) y el desglose "Vend. mes"
  // sigue atado a mesActual.
  const mesUsado = mesesBt[mesesBt.length - 1];
  const precByNc = btPorMes[mesUsado];

  // 2) catálogo, 3) incentivos de TODOS los meses, 4) dto
  const cat = _supaGet('/catalogo_modelos?select=codigo,nombre_corto,nombre_bt,familia&activo=eq.true&order=orden.asc.nullslast,nombre_corto.asc');
  const incPorMes = {};  // mes → nc → {tipo: civa}
  const incDetPorMes = {};  // mes → nc → [ {tipo, montoCiva, montoSiva, condicion, circular} ]  (para mostrar de qué circular viene cada incentivo)
  for (const r of _supaGetAll('/incentivos?select=mes,nombre_corto,tipo,monto_civa,monto_siva,condicion,circular')) {
    if (!incPorMes[r.mes]) incPorMes[r.mes] = {};
    if (!incPorMes[r.mes][r.nombre_corto]) incPorMes[r.mes][r.nombre_corto] = {};
    incPorMes[r.mes][r.nombre_corto][r.tipo] = Number(r.monto_civa) || 0;
    if (!incDetPorMes[r.mes]) incDetPorMes[r.mes] = {};
    if (!incDetPorMes[r.mes][r.nombre_corto]) incDetPorMes[r.mes][r.nombre_corto] = [];
    incDetPorMes[r.mes][r.nombre_corto].push({
      tipo: r.tipo, montoCiva: Number(r.monto_civa) || 0, montoSiva: Number(r.monto_siva) || 0,
      condicion: r.condicion || '', circular: r.circular || '',
    });
  }
  const incByNc = incPorMes[mesUsado] || {};
  const incDetByNc = incDetPorMes[mesUsado] || {};
  const dtoByNc = {};
  for (const d of _supaGet('/dto_tg?select=nombre_corto,dto')) dtoByNc[d.nombre_corto] = Number(d.dto) || 0;

  // 5) stock desde Oversoft POR TRIM EXACTO (vía descripción, distingue High/Outfit,
  //    Highline/Bitono, Extreme/Hero/Black Style aunque compartan código).
  const catByNorm = {};
  // código base → nombre_corto, SOLO códigos que identifican un único producto
  // (fallback para MY nuevos que Oversoft todavía no catalogó, ej "5URTT4 MY27").
  const catByBaseUnico = {};
  for (const c of cat) {
    if (c.nombre_corto) catByNorm[_ntrim(c.nombre_corto)] = c.nombre_corto;
    if (c.nombre_bt)    catByNorm[_ntrim(c.nombre_bt)]    = c.nombre_corto;
    if (c.codigo && c.nombre_corto) {
      const b = _baseCod(c.codigo);
      if (!(b in catByBaseUnico)) catByBaseUnico[b] = c.nombre_corto;
      else if (catByBaseUnico[b] !== c.nombre_corto) catByBaseUnico[b] = null;  // ambiguo
    }
  }
  // Stock Y ventas, ambos genuinos desde Oversoft (por trim exacto).
  let stockPorTrim = {}, stockColorPorTrim = {}, chasisPorTrim = {}, stockTotalOversoft = 0, ventasNc = {}, ventasDet = {}, ventasColorPorTrim = {}, ventasMesPorTrim = {}, diasVentaNc = {}, sinCatalogo = [];
  try {
    const od = _oversoftMotorData(catByNorm, catByBaseUnico);
    stockPorTrim = od.stockPorTrim;
    stockColorPorTrim = od.stockColorPorTrim || {};
    chasisPorTrim = od.chasisPorTrim || {};
    stockTotalOversoft = od.stockTotal;
    ventasNc = od.ventasPorTrim;
    ventasDet = od.ventasDet || {};
    ventasColorPorTrim = od.ventasColorPorTrim || {};
    ventasMesPorTrim = od.ventasMesPorTrim || {};
    diasVentaNc = od.diasVentaPorTrim || {};
    sinCatalogo = od.sinCatalogo || [];
  } catch (e) {}

  // Competencia (elcerokm + espasa, ambos comparables c/FYF)
  const comp = _readCompetencia();

  // Ajustes de precio por color (tabla baratito_ajustes_color; color '*' = todos)
  const ajustesByNc = {};
  try {
    for (const a of _supaGet('/baratito_ajustes_color?select=nombre_corto,color,ajuste')) {
      if (!ajustesByNc[a.nombre_corto]) ajustesByNc[a.nombre_corto] = {};
      ajustesByNc[a.nombre_corto][a.color] = Number(a.ajuste) || 0;
    }
  } catch (e) {}

  const out = [];
  for (const c of cat) {
    const p = precByNc[c.nombre_corto];
    if (!p) continue;
    const lista = Number(p.precio_lista) || 0;
    if (lista <= 0) continue;
    const costo = Number(p.costo_concesionario) || 0;
    const stk = stockPorTrim[c.nombre_corto] || 0;   // stock del TRIM exacto (no del código)
    const ii = incByNc[c.nombre_corto] || {};
    const cc90Iva = Number(ii.performance) || 0;
    const otros = (Number(ii.tactico)||0) + (Number(ii.whosale)||0) + (Number(ii.adicional1)||0) + (Number(ii.adicional2)||0) + (Number(ii.cupo)||0);
    const dto = dtoByNc[c.nombre_corto] || 0;
    const vn = lista * (1 - dto);
    // Ganancia proyectada = MISMA fórmula que la solapa Ventas (_gciaVentaPct),
    // valuando la unidad al precio de oferta sin FyF (22-sep-2026, pedido de Fer:
    // antes el Baratito no le sacaba el IVA al margen y usaba comisión 1,40% /
    // IIBB 1,35%, así que una venta que acá daba empate en Ventas daba pérdida).
    // Pesos y % en NETO de IVA: % = gcia / lista neta, igual que Ventas.
    const ivaM = _ivaModelo((c.nombre_bt || '') + ' ' + c.nombre_corto + ' ' + (c.familia || ''));
    const netoM = 1 / (1 + ivaM);
    const pctM = _gciaVentaPct(vn, ivaM, lista, costo, cc90Iva, otros, false, netoM) || 0;
    const an = pctM * lista * netoM;
    const comision = (1 - vn / lista > 0.05) ? vn * netoM * 0.015 : 0.015 * vn;
    const iibb = Math.max(0.014 * vn * netoM, 0.1 * (vn - costo) * netoM);
    const cheque = 0;

    // Prom. gcia/venta REAL: cada venta de Oversoft valuada con la BT de SU mes.
    // Ventas de meses sin BT cargada (ej. marzo) quedan afuera y se cuentan aparte.
    let gciaSum = 0, gciaN = 0, gciaSinBt = 0;
    for (const vd of (ventasDet[c.nombre_corto] || [])) {
      const btMes = btPorMes[vd.mes] && btPorMes[vd.mes][c.nombre_corto];
      const im = (incPorMes[vd.mes] || {})[c.nombre_corto] || {};
      const listaM = btMes ? Number(btMes.precio_lista) || 0 : 0;
      if (listaM <= 0) { gciaSinBt++; continue; }
      // Autoahorro no cobra condiciones comerciales (igual que getVentasV2).
      const ccM = vd.esAA ? 0 : (Number(im.performance) || 0);
      const otrosM = vd.esAA ? 0 : ((Number(im.tactico)||0) + (Number(im.whosale)||0) + (Number(im.adicional1)||0) + (Number(im.adicional2)||0) + (Number(im.cupo)||0));
      const y = _gciaVentaPct(vd.monto, vd.iva, listaM, Number(btMes.costo_concesionario) || 0, ccM, otrosM, false, _factorNeto(vd.iva, vd.mes));
      if (y === null) { gciaSinBt++; continue; }
      gciaSum += y; gciaN++;
    }

    // Desglose de la columna "Vend. mes" del Reparto: cada venta del mes en
    // curso con su PV, color y ganancia. Se valúa con la BT/incentivos del mes
    // en curso (si todavía no están cargados, cae al último mes cargado, igual
    // que el resto del motor). Es la MISMA fórmula que el prom. gcia de acá
    // (_gciaVentaPct); la solapa Ventas puede dar un peso distinto porque suma
    // accesorios y el tramo de performance real — el front, si tiene esa data
    // cargada, la pisa con la de Ventas.
    const btAct = (btPorMes[mesActual] && btPorMes[mesActual][c.nombre_corto]) || p;
    const iiAct = (incPorMes[mesActual] && incPorMes[mesActual][c.nombre_corto]) || ii;
    const listaAct = Number(btAct.precio_lista) || 0;
    const costoAct = Number(btAct.costo_concesionario) || 0;
    const ccAct = Number(iiAct.performance) || 0;
    const otrosAct = (Number(iiAct.tactico)||0) + (Number(iiAct.whosale)||0) + (Number(iiAct.adicional1)||0) + (Number(iiAct.adicional2)||0) + (Number(iiAct.cupo)||0);
    const ventasMesDet = (ventasMesPorTrim[c.nombre_corto] || []).map(function (v) {
      const netoV = _factorNeto(v.iva, mesActual);
      const pct = _gciaVentaPct(v.monto, v.iva, listaAct, costoAct, v.esAA ? 0 : ccAct, v.esAA ? 0 : otrosAct, false, netoV);
      return {
        pv: v.pv, fecha: v.fecha, serie: v.serie, color: v.color, monto: v.monto,
        esAA: v.esAA,
        gciaPct: pct,
        gciaPesos: pct === null ? null : Math.round(pct * listaAct * netoV),
      };
    });

    out.push({
      modelo:        c.nombre_bt || c.nombre_corto,
      lista:         lista,
      dtoTG:         dto,
      dtoVw:         costo > 0 ? (cc90Iva + otros) / costo : 0,
      precioOferta:  vn + PRECIOS_FYF,
      costoRep:      costo,
      gananciaPct:   pctM,          // gcia neta / lista neta (misma base que Ventas)
      gananciaPesos: an,            // gcia NETA de IVA
      stock:         stk,
      vendidos:      0, vendidos60: 0,
      promGcia:      gciaN ? gciaSum / gciaN : 0,
      promGciaN:     gciaN,          // sobre cuántas ventas se promedió
      promGciaSinBt: gciaSinBt,      // ventas sin BT de su mes (quedan afuera)
      costos:        { iibb: iibb, comision: comision, cheque: cheque, fyf: PRECIOS_FYF },
      incentivos:    { cc90: 0, cc90Iva: cc90Iva, tactico: Number(ii.tactico)||0, whosale: Number(ii.whosale)||0, adicional1: Number(ii.adicional1)||0, adicional2: Number(ii.adicional2)||0, cupo: Number(ii.cupo)||0 },
      // detalle por incentivo (monto c/IVA y s/IVA, condición y CIRCULAR de origen) para el desglose del Baratito
      incentivosDet: incDetByNc[c.nombre_corto] || [],
      mesIncentivos: mesUsado,
      ventasPorMes:  ventasNc[c.nombre_corto] || {},
      // ventas por color y por mes (rotación por color en el Reparto)
      ventasColorPorMes: ventasColorPorTrim[c.nombre_corto] || {},
      // detalle PV x PV de las vendidas del mes en curso (desglose de "Vend. mes")
      ventasMesDet:  ventasMesDet,
      // rotación REAL: días promedio en venderse desde que la unidad entra al
      // sistema (últimos 12 meses). Ver _diasEnVenta.
      diasVenta:     diasVentaNc[c.nombre_corto] || null,
      // stock por color (Oversoft) + ajustes de precio por color ('*' = todos)
      colores:       Object.entries(stockColorPorTrim[c.nombre_corto] || {})
                       .map(([col, n]) => ({ color: col, stock: n }))
                       .sort((a, b) => b.stock - a.stock || a.color.localeCompare(b.color)),
      chasis:        chasisPorTrim[c.nombre_corto] || [],
      ajustes:       ajustesByNc[c.nombre_corto] || {},
      nombreCorto:   c.nombre_corto,    // clave para guardar ajustes
      competencia:   comp.porModelo[_ntrim(c.nombre_bt || c.nombre_corto)] || comp.porModelo[_ntrim(c.nombre_corto)] || null,
      sim:           { lista: lista, costoRep: costo, cc90Iva: cc90Iva, otros: lista > 0 ? otros / lista : 0, iva: ivaM },
      codigo:        c.codigo, familia: c.familia,
    });
  }
  // Orden: ya viene del catálogo (catalogo_modelos.orden, congelado en Supabase
  // desde el orden de Baratito). `out` se arma iterando `cat` ya ordenado, así
  // que no hace falta leer "Actual BT" (antes se leía la madre para esto).

  let stockCatalogado = 0;
  for (const m of out) stockCatalogado += (Number(m.stock) || 0);
  return {
    modelos: out, total: out.length, fuente: 'Motor TGA · Supabase (lista ' + mesUsado + ' + incentivos + Oversoft)',
    stockTotalOversoft: stockTotalOversoft,   // todas las unidades NO entregadas en Oversoft
    stockCatalogado: stockCatalogado,         // las que caen en un modelo del catálogo
    sinCatalogo: sinCatalogo,                 // descripciones de Oversoft que no matchean el catálogo
    competenciaActualizado: comp.actualizado, // sello de la última corrida del scraper de competencia
    constantes: { fyf: PRECIOS_FYF, iibb: 0.014, comision: 0.015, cheque: 0, iva: 1.21, formula: 'ventas' },
    updatedAt: new Date().toISOString(),
  };
}

// Guarda/borra un ajuste de precio por color del Baratito (tabla
// baratito_ajustes_color en Supabase). body: { modelo: nombre_corto,
// color: '*'|descripción, ajuste: pesos sobre el precio base }.
// ajuste 0 o vacío = borrar (vuelve al precio base).
function saveAjusteColor(body) {
  const nc = String(body.modelo || '').trim();
  const color = String(body.color || '*').trim() || '*';
  const ajuste = Number(body.ajuste) || 0;
  if (!nc) return { error: 'falta modelo' };
  const h = { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY, 'Content-Type': 'application/json' };
  let res;
  if (!ajuste) {
    const filtro = '?nombre_corto=eq.' + encodeURIComponent(nc) + '&color=eq.' + encodeURIComponent(color);
    res = UrlFetchApp.fetch(SUPA_URL + '/baratito_ajustes_color' + filtro, { method: 'delete', headers: h, muteHttpExceptions: true });
  } else {
    res = UrlFetchApp.fetch(SUPA_URL + '/baratito_ajustes_color?on_conflict=nombre_corto,color', {
      method: 'post',
      headers: Object.assign({ Prefer: 'resolution=merge-duplicates' }, h),
      payload: JSON.stringify({ nombre_corto: nc, color: color, ajuste: ajuste, updated_at: new Date().toISOString() }),
      muteHttpExceptions: true,
    });
  }
  if (res.getResponseCode() >= 300) return { error: 'guardar ajuste falló: ' + res.getContentText().slice(0, 200) };
  try { CacheService.getScriptCache().remove('motor'); } catch (e) {}   // que el próximo load lo traiga
  return { ok: true, modelo: nc, color: color, ajuste: ajuste };
}

// POST endpoint para guardar pagos parseados de los PDFs de VW.
// Acepta dos formatos para evitar el problema de redirect POST→GET en browsers:
//   1. FormData con field 'payload' (preferido desde el frontend)
//   2. Body crudo JSON (compat con curl/PowerShell)
function doPost(e) {
  try {
    let body = {};
    // Formato 1: FormData con 'payload'
    if (e && e.parameter && e.parameter.payload) {
      body = JSON.parse(e.parameter.payload);
    } else if (e && e.postData && e.postData.contents) {
      // Formato 2: body crudo JSON
      try { body = JSON.parse(e.postData.contents); } catch (_) { body = {}; }
    }
    if (!_autorizado_(body.token)) {
      return jsonResponse({ error: 'forbidden' });
    }
    const accion = String(body.accion || 'guardar').toLowerCase();
    if (accion === 'guardar')              return jsonResponse(savePagosVW(body.pagos || []));
    if (accion === 'eliminar')             return jsonResponse(deletePagoVW(body.ncNum));
    if (accion === 'setobjetivo')          return jsonResponse(setObjetivoPat(body));
    if (accion === 'setobjetivocompra')    return jsonResponse(setObjetivoCompra(body));
    if (accion === 'cargarreparto')        return jsonResponse(cargarReparto(body));
    if (accion === 'elegirreparto')        return jsonResponse(marcarElegido(body));
    if (accion === 'comprarreparto')       return jsonResponse(marcarComprado(body));
    if (accion === 'deshacerreparto')      return jsonResponse(desmarcarComprado(body));
    if (accion === 'okreparto')            return jsonResponse(darOkReparto(body));
    if (accion === 'reabrirreparto')       return jsonResponse(reabrirReparto(body));
    if (accion === 'agregarmanualreparto') return jsonResponse(agregarUnidadManual(body));
    if (accion === 'setmargenunidad')      return jsonResponse(setMargenUnidad(body));
    if (accion === 'setmargenesunidad')    return jsonResponse(setMargenesUnidad(body));
    if (accion === 'setseriecompra')       return jsonResponse(setSerieCompra(body));
    if (accion === 'guardarcoloresreparto') return jsonResponse(guardarColoresReparto(body));
    if (accion === 'setindustria')         return jsonResponse(setIndustria(body));
    if (accion === 'setbaratitosnapshot')  return jsonResponse(saveBaratitoSnapshots(body.snapshots || []));
    if (accion === 'resetbaratito')        return jsonResponse(resetBaratitoBaseline());
    if (accion === 'initbaratitobaseline') return jsonResponse(initBaratitoBaselineIfEmpty());
    if (accion === 'setajustecolor')       return jsonResponse(saveAjusteColor(body));
    if (accion === 'expocambio')           return jsonResponse(cambioExposicion(body));  // agregar / sacar / mover una unidad de exposición (sin WhatsApp)
    if (accion === 'reponer')              return jsonResponse(reponerExposicion(body)); // repone una unidad de exposición vendida y avisa por WhatsApp
    if (accion === 'setadmventa')          return jsonResponse(saveAdmVenta(body));
    if (accion === 'setventamanual')       return jsonResponse(saveVentaManual(body));
    if (accion === 'setpreciolista')       return jsonResponse(savePrecioLista(body));        // editar 1 fila de precios_lista
    if (accion === 'setprecioslista')      return jsonResponse(guardarPreciosListaBulk(body)); // carga masiva de una lista nueva
    if (accion === 'setcompravw')          return jsonResponse(saveCompraVW(body));
    if (accion === 'delcompravw')          return jsonResponse(delCompraVW(body));
    if (accion === 'instalartriggersnapshot') return jsonResponse(_instalarTriggerSnapshot());
    return jsonResponse({ error: 'accion desconocida: ' + accion });
  } catch (err) {
    return jsonResponse({ error: String(err && err.message || err) });
  }
}

// TTL del cache server-side. La primera request del minuto paga ~3-5s leyendo
// IMPORTRANGE; las siguientes vuelven en ~200ms. Con auto-refresh cada 10 min
// y el botón "Actualizar" que pasa &fresh=1, 90s es invisible para el usuario.
const CACHE_TTL_SEC = 600;   // 10 min. Antes 90s: el cache vencia antes de que volvieras a entrar
                             // y casi todo recalculaba de cero. La data de fondo (Oversoft) sincroniza
                             // cada ~5 min, asi que 10 min no te hace perder frescura real.

// Cache del response completo por tipo. Si el valor supera 100KB (límite de
// CacheService) el put tira excepción, lo ignoramos y devolvemos fresco igual.
function _cached(key, ttlSec, fresh, fn) {
  const cache = CacheService.getScriptCache();
  if (!fresh) {
    const hit = cache.get(key);
    if (hit) {
      try {
        const parsed = JSON.parse(hit);
        parsed._cached = true;  // útil para debug en frontend
        return parsed;
      } catch (e) { /* cache corrupto, refetch */ }
    }
  }
  const data = fn();
  // Un error NO se cachea: si no, un fallo transitorio de la fuente queda pegado
  // todo el TTL (el precalentado usa CACHE_TTL_WARM = 25 min) y parece un dato.
  if (data && data.error) return data;
  try {
    cache.put(key, JSON.stringify(data), ttlSec);
  } catch (e) { /* >100KB o cuota, no cacheable */ }
  return data;
}

// ---------------------------------------------------------------------------
// CACHE "GRANDE" (responses > 100KB) + PRECALENTADO POR TRIGGER
// ---------------------------------------------------------------------------
// CacheService limita cada VALOR a 100KB. comprasvw (~290KB), stock (~133KB) y
// ventas (~128KB) lo superan → con _cached() NO se cacheaban nunca y cada carga
// recalculaba (compras tardaba ~14s SIEMPRE). Acá partimos el JSON en trozos de
// ~45.000 chars (≤100KB aun con acentos = 2 bytes) bajo claves key_c0, key_c1…
// y un manifest key_meta con la cantidad de trozos. Si falta un trozo (venció),
// se trata como miss y se recalcula.
const CACHE_TTL_WARM = 1500;  // 25 min: sobrevive al ciclo de precalentado de 10'

function _cacheBigPut(key, s, ttlSec) {
  const cache = CacheService.getScriptCache();
  const CHUNK = 45000;
  const n = Math.ceil(s.length / CHUNK) || 1;
  const obj = {};
  for (let i = 0; i < n; i++) obj[key + '_c' + i] = s.substring(i * CHUNK, (i + 1) * CHUNK);
  obj[key + '_meta'] = String(n);
  cache.putAll(obj, ttlSec);
}
function _cacheBigGet(key) {
  const cache = CacheService.getScriptCache();
  const meta = cache.get(key + '_meta');
  if (!meta) return null;
  const n = parseInt(meta, 10);
  const keys = [];
  for (let i = 0; i < n; i++) keys.push(key + '_c' + i);
  const all = cache.getAll(keys);
  let s = '';
  for (let i = 0; i < n; i++) {
    const part = all[key + '_c' + i];
    if (part == null) return null;  // un trozo venció → cache inválido, refetch
    s += part;
  }
  return s;
}
// Invalida un cache grande (y de paso la clave plana vieja por si quedó algo).
function _cacheDrop(key) {
  const cache = CacheService.getScriptCache();
  try {
    const meta = cache.get(key + '_meta');
    const keys = [key, key + '_meta'];
    if (meta) { const n = parseInt(meta, 10); for (let i = 0; i < n; i++) keys.push(key + '_c' + i); }
    cache.removeAll(keys);
  } catch (e) { /* noop */ }
}
function _cachedBig(key, ttlSec, fresh, fn) {
  if (!fresh) {
    const hit = _cacheBigGet(key);
    if (hit) {
      try { const p = JSON.parse(hit); p._cached = true; return p; } catch (e) { /* corrupto */ }
    }
  }
  const data = fn();
  if (data && data.error) return data;   // mismo criterio que _cached: el error no se cachea
  try { _cacheBigPut(key, JSON.stringify(data), ttlSec); } catch (e) { /* no cacheable */ }
  return data;
}

// Trigger cada 10': recalcula TODOS los endpoints pesados (no solo compras) y los
// deja calientes en el cache, así el usuario nunca paga el recompute al entrar.
// Cubre el Resumen completo (stock Oversoft + ventas + patentamientos + compras) +
// las solapas pesadas. ~30-40s por corrida.
// Horario del precalentado: lun-sáb 8 a 20 (Argentina). Fuera de eso no corre: el
// cache 24/7 (2 triggers × 144/día) agotaba la cuota diaria de urlfetch (28-12-2026,
// "Servicio solicitado demasiadas veces: urlfetch" en Adm. ventas). Fuera de horario
// el primero que entra paga el camino frío (~45s) y deja el cache tibio.
function _enHorarioPrecalentado() {
  const ahora = new Date();
  const h = parseInt(Utilities.formatDate(ahora, 'America/Argentina/Buenos_Aires', 'H'), 10);
  const dia = parseInt(Utilities.formatDate(ahora, 'America/Argentina/Buenos_Aires', 'u'), 10); // 1=lun … 7=dom
  return dia !== 7 && h >= 8 && h < 20;
}
function precalentarCache() {
  if (!_enHorarioPrecalentado()) return;
  // Endpoints grandes (>100KB) → cache chunked. comprasvw ~300KB, ventasv2 ~112KB:
  // con _cached el put fallaba en silencio y NO cacheaban nunca.
  // admventas (~490KB, ~40 fetches a la réplica, ~45s) se calienta en SU PROPIO
  // trigger (precalentarAdmVentas): iba ÚLTIMO acá y, sumado a comprasvw+ventasv2,
  // se pasaba del límite de ~6' del trigger → no llegaba a cachear → el usuario caía
  // al camino frío de 45s ("Adm. ventas a veces no carga"). Separado, cada trigger
  // tiene margen de sobra y admventas queda siempre tibio.
  const big = [['comprasvw', getComprasVW], ['ventasv2', getVentasV2]];
  big.forEach(function (j) {
    try { _cachedBig(j[0], CACHE_TTL_WARM, true, j[1]); }
    catch (e) { Logger.log('precalentar ' + j[0] + ': ' + e); }
  });
  // Endpoints chicos cacheados con _cached → los reescribimos con TTL WARM para
  // que sobrevivan al ciclo (sino vencerian a los 10 min de CACHE_TTL_SEC).
  const small = [['saldoscompras', getSaldosCompras], ['stockhist', getStockHist],
                 ['patentamientos', getPatentamientos], ['gastosmap', getGastosMap]];
  small.forEach(function (j) {
    try { _cached(j[0], CACHE_TTL_WARM, true, j[1]); }
    catch (e) { Logger.log('precalentar ' + j[0] + ': ' + e); }
  });
  // Stock en vivo de Oversoft (la query del Resumen/Stock): fresh=1 fuerza el refetch
  // y reescribe la clave de cache que va a leer el front.
  try { getOversoft({ tabla: 'unidades', qs: OVS_STOCK_QS, fresh: '1' }); }
  catch (e) { Logger.log('precalentar oversoft unidades: ' + e); }
}
// admventas es el endpoint más pesado (~490KB, ~45s): trigger propio de 10' para que
// no compita por el límite de ejecución con comprasvw/ventasv2 y quede siempre tibio.
function precalentarAdmVentas() {
  if (!_enHorarioPrecalentado()) return;
  try { _cachedBig('admventas', CACHE_TTL_WARM, true, getAdmVentas); }
  catch (e) { Logger.log('precalentar admventas: ' + e); }
}
// Correr UNA vez a mano desde el editor (o ?tipo=instalarprecalentado) para instalar
// los triggers de 10 min: uno general (stock/ventas/compras/patent) y otro para adm.
function instalarPrecalentado() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    var fn = t.getHandlerFunction();
    if (fn === 'precalentarCache' || fn === 'precalentarAdmVentas') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('precalentarCache').timeBased().everyMinutes(10).create();
  ScriptApp.newTrigger('precalentarAdmVentas').timeBased().everyMinutes(10).create();
  precalentarCache();        // calentar ya mismo
  precalentarAdmVentas();    // admventas en su propio paso
  return 'Triggers de 10 min instalados (cache general + admventas aparte) + cache precalentado.';
}

// Devuelve TODAS las filas de la hoja ventas sin filtrar (excepto vacías
// totales), con las columnas crudas que más nos importan + el mesKey calculado.
// Para diagnosticar conteos. Opcional: ?desde=N&hasta=M filtra por # venta.
function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// =======================================================================
// OVERSOFT — proxy server-side a la réplica de SOLO LECTURA de Tito González
// (Supabase project "Oversoft"). La anon key vive acá en el backend; el
// navegador nunca la ve (recomendación de seguridad del doc ACCESO-GESTION).
//
// Uso desde el front (ver helper oversoft() en index.html):
//   ?tipo=oversoft&tabla=detcash&qs=<querystring PostgREST URL-encoded>[&count=1]
//
//   - tabla: solo las de la whitelist (OVERSOFT_TABLAS).
//   - qs:    todo lo que va después del "?" de PostgREST, ej:
//              select=fecha,importe,motivo,referencia&order=fecha.desc&limit=10
//            El front debe %-encodear los valores con espacios/caracteres raros
//            (ej. referencia=eq.PV%2008015/1) y mandar el qs entero como param.
//   - count=1: pide el total (header Prefer: count=exact) y devuelve
//              { count: <total>, rows: [...] } en vez del array pelado.
//
// Devuelve el array de filas tal cual PostgREST (o {count, rows} si count=1).
// =======================================================================
const OVERSOFT_URL = 'https://lezxwesdsqgracawcwcy.supabase.co/rest/v1';
const OVERSOFT_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imxlenh3ZXNkc3FncmFjYXdjd2N5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODA2MDE3ODcsImV4cCI6MjA5NjE3Nzc4N30.RU9P3pFpJSamsXQrinwWQpvmktBdYarUC3ksaqgw-JQ';
// Whitelist de tablas que el proxy deja consultar (sumá acá cuando agreguen más).
const OVERSOFT_TABLAS = ['detcash', 'servicios_ordenes', 'unidades', 'modelos', 'colores'];

// La réplica es de SOLO LECTURA y sincroniza cada ~5 min, asi que cachear los GET
// del proxy (cache chunked, las unidades superan 100KB) evita pegarle en vivo en
// cada carga de Stock/Resumen. Se saltea con &fresh=1 (boton Actualizar).
const OVS_TTL = 900;  // 15 min (sobrevive al ciclo de precalentado de 10')

// Query EXACTA de stock que usa el front (loadOversoftStock en index.html). Debe
// coincidir char-por-char para que el precalentado caliente la misma clave de cache.
const OVS_STOCK_QS = 'select=serie,modelo,color,recibida,entregada,asignada,preventa,fechadepedido,fechaderecepcion&entregada=eq.false&asignada=eq.false&preventa=eq.&limit=2000';

function getOversoft(params) {
  const tabla = String(params.tabla || '').trim().toLowerCase();
  if (OVERSOFT_TABLAS.indexOf(tabla) === -1) {
    return { error: 'tabla no permitida: ' + tabla, permitidas: OVERSOFT_TABLAS };
  }

  const qs        = String(params.qs || '').trim();
  const wantCount = String(params.count || '') === '1';
  const fresh     = String(params.fresh || '') === '1';
  const url = OVERSOFT_URL + '/' + tabla + (qs ? '?' + qs : '');

  // Cache solo de lecturas normales (no count). Clave = hash MD5 de tabla+qs.
  const cacheKey = !wantCount ? 'ovs_' + _md5(tabla + '?' + qs) : null;
  if (cacheKey && !fresh) {
    const hit = _cacheBigGet(cacheKey);
    if (hit) { try { return JSON.parse(hit); } catch (e) { /* corrupto, refetch */ } }
  }

  const headers = { apikey: OVERSOFT_KEY, Authorization: 'Bearer ' + OVERSOFT_KEY };
  if (wantCount) headers.Prefer = 'count=exact';

  const res  = UrlFetchApp.fetch(url, { headers: headers, muteHttpExceptions: true });
  const code = res.getResponseCode();
  const text = res.getContentText();

  if (code < 200 || code >= 300) {
    return { error: 'oversoft ' + code, detalle: text, url: url };
  }

  const rows = JSON.parse(text);
  if (!wantCount) {
    if (cacheKey) { try { _cacheBigPut(cacheKey, JSON.stringify(rows), OVS_TTL); } catch (e) { /* no cacheable */ } }
    return rows;
  }

  // Content-Range viene como "0-9/123" → total = lo de después de la barra.
  const cr    = res.getAllHeaders()['Content-Range'] || '';
  const total = cr.indexOf('/') > -1 ? Number(cr.split('/')[1]) : rows.length;
  return { count: total, rows: rows };
}

// MD5 hex de un string (para claves de cache cortas y estables).
function _md5(s) {
  const d = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, String(s), Utilities.Charset.UTF_8);
  let out = '';
  for (let i = 0; i < d.length; i++) { const b = (d[i] < 0 ? d[i] + 256 : d[i]).toString(16); out += (b.length === 1 ? '0' : '') + b; }
  return out;
}

// Corré esta función UNA vez desde el editor (selector de función → Ejecutar)
// para autorizar el permiso de red (script.external_request). Mirá el resultado
// en el Registro de ejecución. No hace falta redeployar después.
function _testOversoft() {
  Logger.log(getOversoft({ tabla: 'detcash', qs: 'select=fecha,importe&order=fecha.desc&limit=3' }));
}

// Sello de última sincronización de la réplica Oversoft (fila `ciclo_global` de
// sync_status). Devuelve { iso, ok } con el timestamptz UTC, o null si no se pudo
// leer. Lo usa el indicador global de la cabecera (tipo=oversoftsync) y el embed
// de la solapa Ventas (getVentasV2).
function getOversoftSync() {
  try {
    const url = OVERSOFT_URL + '/sync_status?select=last_sync,ok&tabla=eq.ciclo_global';
    const res = UrlFetchApp.fetch(url, { headers: { apikey: OVERSOFT_KEY, Authorization: 'Bearer ' + OVERSOFT_KEY }, muteHttpExceptions: true });
    if (res.getResponseCode() >= 300) return null;
    const rows = JSON.parse(res.getContentText());
    if (!rows.length) return null;
    return { iso: rows[0].last_sync, ok: rows[0].ok };
  } catch (e) { return null; }
}

// =======================================================================
// SALDOS — proxy a saldos-tga (tipo=compras) para el cruce paga/impaga + venc.
// =======================================================================
// La solapa "Stock Oversoft" cruza por serie las unidades con la planilla de
// compras de saldos-tga, que es la única fuente que tiene el VENCIMIENTO del
// pago a VW. Pasa por acá (server-side) para evitar CORS y cachear el response.
// Devolvemos solo lo necesario (response chico para que entre en el cache).
const SALDOS_URL   = 'https://script.google.com/macros/s/AKfycbyRTqqpQMjKDL82Z5Cjd9IJWPQnINF0LAEvji8FizfXMBO8Cz0IVbTSnQnNmH_rRxz9yg/exec';
function getSaldosCompras() {
  // El token viejo murió el 22-9-2026: SALDOS solo acepta este token de servidor
  // (Script Property SERVER_TOKEN del otro lado) o una sesión firmada del SSO.
  const tok = _appConfig_('saldos_server_token');
  if (!tok) return { error: 'saldos: falta app_config.saldos_server_token', unidades: [] };
  const url = SALDOS_URL + '?token=' + encodeURIComponent(tok) + '&tipo=compras';

  // El /exec de SALDOS le contesta 404 a UrlFetchApp de a ratos (medido 22-9:
  // ~1 de cada 3, con el mismo token andando por curl y desde gestion-next).
  // Sin reintento, un 404 suelto del precalentador dejaba Stock Oversoft sin
  // vencimientos hasta 25 min, porque _cached() se guardaba también el error.
  let res = null, code = 0;
  for (let intento = 0; intento < 3; intento++) {
    if (intento) Utilities.sleep(800 * intento);
    try {
      res  = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
      code = res.getResponseCode();
      if (code >= 200 && code < 300) break;
    } catch (e) { res = null; code = 0; }
  }
  if (!res || code < 200 || code >= 300) {
    return { error: 'saldos ' + (code || 'sin respuesta'), unidades: [] };
  }
  let data;
  try { data = JSON.parse(res.getContentText()); }
  catch (e) { return { error: 'saldos json invalido', unidades: [] }; }
  if (data && data.error) return { error: 'saldos: ' + data.error, unidades: [] };

  const slim = (data.unidades || []).map(function (u) {
    return {
      serie:     String(u.serie || '').trim(),
      modelo:    String(u.modelo || '').trim(),
      fechaFc:   String(u.fechaFc || '').trim(),
      vence:     String(u.vence || '').trim(),
      fechaPago: String(u.fechaPago || '').trim(),
      total:     Number(u.total || 0),
      importe:   Number(u.importe || 0),
      impaga:    !!u.impaga,
    };
  });
  return { unidades: slim, updatedAt: data.updatedAt || new Date().toISOString() };
}

function _testSaldosCompras() {
  const r = getSaldosCompras();
  Logger.log('unidades: ' + (r.unidades || []).length + ' · impagas: ' + (r.unidades || []).filter(function (u) { return u.impaga; }).length);
}

// =======================================================================
// STOCK
// =======================================================================
// Datos históricos congelados (monto/fecha/color/nombre) de las unidades que
// estaban en la planilla. Se usan como respaldo en el Stock Oversoft cuando
// Compras VW (Valeria) no tiene el dato. Reemplaza la lectura viva de la hoja.
function getStockHist() {
  return { unidades: _supaGet('/stock_hist?select=serie,monto,fecha,color,unidad,pago_estado&limit=20000') };
}

// =======================================================================
// VENTAS
// =======================================================================
// Hoja "ventas" = espejo (IMPORTRANGE) de "PVs" de la planilla madre.
// Columnas que importan al front (A..J + X..Z):
//   A # venta del mes      H # serie
//   B fecha preventa       I modelo vendido
//   C # preventa           J color vendido
//   D monto fc venta       X gcia x venta $
//   E IVA %                Y gcia x venta %
//   F acc                  Z gcia neta acumulada $
//   G costo histórico
//
// Filtro: solo desde VENTAS_MES_MINIMO (2026-03) en adelante.
// Orden: igual que la planilla (no reordenamos).
// Mapea un texto libre del campo "vendedor" a uno de los 9 oficiales,
// o devuelve null si no reconoce.
// Reglas:
//   - case + acento-insensitive
//   - "TG", "TG-PATRI", "TG ALGO", "Maximiliano..." → 'TG'
//   - Apellidos únicos: Fazzini, Loisi, Alonso, Buena, Bandiera, Naddeo
//   - Castro: si menciona "marta" → Marta; sino → Jose
function _matchVendedor(raw) {
  const n = _norm(raw);
  if (!n) return null;

  // TG (gerencia): la palabra "tg" como token (separadores: espacio, guion,
  // punto, coma), o "Maximiliano", o "Cata" (alias de gerencia).
  if (/(^|[\s\-.,])tg($|[\s\-.,])/.test(n)) return 'TG';
  if (/^t\.?\s*g\.?$/.test(n))               return 'TG';   // "T.G." (Oversoft)
  if (n.indexOf('maximiliano') >= 0)         return 'TG';
  if (n.indexOf('cata') >= 0)                return 'TG';

  if (n.indexOf('fazzini')  >= 0) return 'Jorge Fazzini';
  if (n.indexOf('loisi')    >= 0) return 'Antonio Loisi';
  if (n.indexOf('alonso')   >= 0) return 'Ines Alonso';
  if (n.indexOf('buena')    >= 0) return 'Gisela Buena';
  if (n.indexOf('bandiera') >= 0) return 'Tomas Bandiera';
  // Naddeo: tolero typo "Nadeo" (con una D) — es frecuente en la planilla
  if (n.indexOf('naddeo') >= 0 || n.indexOf('nadeo') >= 0) return 'Julian Naddeo';

  // Castro: dos personas (Jose y Marta) — desambiguar por primer nombre
  if (n.indexOf('castro') >= 0 || n.indexOf('marta') >= 0 || /\bjose\b/.test(n)) {
    if (n.indexOf('marta') >= 0) return 'Marta Castro';
    return 'Jose Castro';
  }

  return null;  // No matchea ningún oficial → se reporta como "no reconocido"
}

function _norm(s) {
  // Lowercase, sin acentos, trim. Uso \u escape para que el regex sea claro
  // y no dependa de encoding del archivo.
  return String(s || '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .trim();
}

// =======================================================================
// PATENTAMIENTOS
// =======================================================================
// Desde 12-jun se arma 100% desde la data de Adm. de ventas (getAdmVentas):
// Oversoft pone lo automático (fecha de patentamiento, dominio, serie,
// cliente, vendedor, modelo, fecha PV) y la tabla adm_ventas lo manual
// (mes confirmado por la adm, patenta TG/CL/RE, admin, tipo carpeta,
// reventa/particular). La hoja espejo del Sheet YA NO se lee acá — solo la
// usa la migración una-vez (migrarAdmVentasDesdeHoja).
//
// Mes de cada carpeta (la base de objetivos, recupero e industria):
//   1) fecha real de patentamiento de Oversoft → mes (manda siempre)
//   2) si todavía no está patentada → mes_patentamiento cargado por la adm
//      (sirve de estimado para que la carpeta cuente como pendiente del mes)
//   3) sin ninguno de los dos → MES EN CURSO (pendiente del mes corriente;
//      la adm le cambia el mes si corresponde a otro)
// Filtro: solo desde PATENTAMIENTOS_MES_MINIMO (2026-04).
// _MES_TXT_A_NUM lo sigue usando la migración (col F texto "ABRIL").
const _MES_TXT_A_NUM = {
  'enero':'01','febrero':'02','marzo':'03','abril':'04','mayo':'05',
  'junio':'06','julio':'07','agosto':'08','septiembre':'09','sept':'09',
  'octubre':'10','noviembre':'11','diciembre':'12'
};

// Tipo de carpeta canónico (col I "AA, Contado o financiado"). La planilla
// tiene variaciones libres por admin: "TRAD", "FINANCIADO VW", "FINANCIA VW",
// "FINANCIA NACION ROCIO", "FIANCIA GALICIA" (typo), etc. Lo agrupamos en 4
// buckets para que los desgloses no se vean fragmentados.
// Etiquetas cortas a propósito: los desgloses tienen ~90px para el label.
// Variantes largas se truncaban con ellipsis en las cards más angostas.
const TIPO_CARPETA_CANON = {
  TRAD:    'Contado',
  VW:      'VW',
  PLAN:    'Plan ahorro',
  EXTERNO: 'Banco externo',
};

function _normTipoCarpeta(raw) {
  const s0 = String(raw || '').trim();
  if (!s0) return '';
  const s = s0.toUpperCase()
    .replace(/[ÁÄÀÂ]/g,'A').replace(/[ÉËÈÊ]/g,'E').replace(/[ÍÏÌÎ]/g,'I')
    .replace(/[ÓÖÒÔ]/g,'O').replace(/[ÚÜÙÛ]/g,'U');
  if (/\bTRAD/.test(s) || /\bCONTAD/.test(s))                                                    return TIPO_CARPETA_CANON.TRAD;
  if (/PLAN.*AHORR|AHORR.*PLAN/.test(s))                                                         return TIPO_CARPETA_CANON.PLAN;
  // "Financia Francés" lo opera el banco Francés pero la financiación es VW
  // (cobramos como Financiado VW, no como banco externo).
  if (/FRANC[EÉ]S/.test(s))                                                                       return TIPO_CARPETA_CANON.VW;
  // Bancos externos reales: variantes y typos comunes
  if (/GALI?CI|GALICA|NACION|HSBC|SUPERVIELLE|MACRO|SANTANDER|BBVA|ICBC|PATAGONIA/.test(s))      return TIPO_CARPETA_CANON.EXTERNO;
  if (/\bVW\b|VOLKSWAGEN/.test(s))                                                               return TIPO_CARPETA_CANON.VW;
  // "FINANCIADO" / "FINANCIA" / "FIANCIA" / "FIANANCIA" sin marca → asumo VW (lo más común)
  if (/FI(N|A)A?NA?CI?[AO]/.test(s))                                                             return TIPO_CARPETA_CANON.VW;
  return s0;  // sin clasificar → devuelvo el raw
}

// 'TG'/'CL'/'RE' (selects nuevos del portal) y valores históricos migrados
// de la hoja ('CLIENTE', 'REVENTA', 'REVENTA ROCIO') → TG / CLIENTE / REVENTA
// (lo que esperan los badges y desgloses del front).
function _normPatenta(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (!s) return '';
  if (s.indexOf('TG') === 0) return 'TG';
  if (s.indexOf('CL') === 0) return 'CLIENTE';
  if (s.indexOf('RE') === 0) return 'REVENTA';
  return s;
}

// PARTICULAR / REVENTA. La hoja vieja traía basura de fórmulas ('0', '#N/D')
// que migró tal cual → la tratamos como vacío.
function _normRevPart(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (!s || s === '0' || s === '#N/D') return '';
  if (s.indexOf('PARTIC') >= 0) return 'PARTICULAR';
  if (s.indexOf('REVENTA') >= 0 || s === 'RE') return 'REVENTA';
  return s;
}

// '2026-06-11' → '11/06/2026'
function _dmaFromIso(iso) {
  const s = String(iso || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return s.slice(8, 10) + '/' + s.slice(5, 7) + '/' + s.slice(0, 4);
}

function getPatentamientos() {
  const adm = getAdmVentas();   // Oversoft en vivo + manual adm_ventas

  const carpetas = [];
  const cuentaPorMes = {};

  // Orden por id de creación ascendente: el número de carpeta (#) reproduce
  // el correlativo real de carga en Oversoft (fecha+hora).
  const ventas = (adm.ventas || []).slice()
    .sort((a, b) => (a.pvId || 0) - (b.pvId || 0));

  let num = 0;
  for (const v of ventas) {
    const m = v.manual || {};

    let mesKey, mesKeyOrigen;
    if (v.especial) {
      // PV especial/abierta (excepción): NO cuenta en ningún mes (ni siquiera si
      // tiene un mes manual guardado) hasta que se la deje de tratar como especial.
      mesKey = null;
      mesKeyOrigen = 'especial';
    } else if (v.fechaPatentamiento) {
      // fechaPatentamiento ya viene resuelta: Oversoft si la tiene, si no la que
      // anticipó la adm a mano (unidad sin recibir, ver _patEfectiva).
      mesKey = String(v.fechaPatentamiento).slice(0, 7);
      mesKeyOrigen = (v.patOrigen === 'adm') ? 'patmanual' : 'oversoft';
    } else if (m.mes_patentamiento) {
      mesKey = String(m.mes_patentamiento).slice(0, 7);
      mesKeyOrigen = 'adm';
    } else {
      // Sin fecha real ni mes confirmado en la adm → NO se cuenta en ningún mes
      // hasta que la adm le asigne el mes de patentamiento (o se patente en Oversoft).
      mesKey = null;
      mesKeyOrigen = 'sinmes';
    }
    if (mesKey && mesKey < PATENTAMIENTOS_MES_MINIMO) continue;

    num++;
    if (mesKey) cuentaPorMes[mesKey] = (cuentaPorMes[mesKey] || 0) + 1;

    // Rev/Part: cuando la administrativa no cargó la columna, se deriva de
    // "Patenta" (RE ⇒ la operación ES una reventa; CL ⇒ patenta el cliente
    // final ⇒ particular). Pasa seguido: en 8731/3 Mónica puso RE en Patenta y
    // dejó Rev/Part vacío. TG no se infiere: patentamos nosotros tanto para
    // particulares como para revendedores. Va marcado como inferido para que se
    // distinga de lo cargado a mano.
    const patentaA  = _normPatenta(m.patenta);                       // TG / CLIENTE / REVENTA
    let revPart     = _normRevPart(m.reventa_particular);
    let revPartInfe = false;
    if (!revPart) {
      if      (patentaA === 'REVENTA') { revPart = 'REVENTA';    revPartInfe = true; }
      else if (patentaA === 'CLIENTE') { revPart = 'PARTICULAR'; revPartInfe = true; }
    }

    carpetas.push({
      num:                num,
      pv:                 v.preventa,
      serie:              v.serie,
      mesPatente:         String(m.mes_patentamiento || ''),         // 'yyyy-mm' confirmado por la adm
      mesKey:             mesKey,                                    // 'yyyy-mm'
      patentaA:           patentaA,                                  // TG / CLIENTE / REVENTA
      admin:              String(m.admin || '').trim().toUpperCase(),
      tipoCarpeta:        String(m.tipo_carpeta || '').trim().toUpperCase(),
      tipoCarpetaCanon:   _normTipoCarpeta(m.tipo_carpeta),          // 4 buckets
      reventaOParticular: revPart,
      revPartInferido:    revPartInfe,                               // derivado de Patenta, no cargado
      vendedor:           _matchVendedor(v.vendedor),                // → oficial o null
      vendedorRaw:        v.vendedor,
      cliente:            v.cliente,
      modelo:             v.modelo,
      fechaPvIso:         v.fechaPv,
      fechaPvStr:         _dmaFromIso(v.fechaPv),
      fechaPatIso:        v.fechaPatentamiento,
      fechaPatStr:        _dmaFromIso(v.fechaPatentamiento),
      patentada:          !!v.fechaPatentamiento,
      mesKeyOrigen:       mesKeyOrigen,                              // 'oversoft' | 'patmanual' | 'adm'
      patOrigen:          v.patOrigen || '',                         // 'oversoft' | 'adm' (anticipado) | ''
      patDifiere:         !!v.patDifiere,
      dominio:            v.dominio,
    });
  }

  const meses = Object.keys(cuentaPorMes).sort().reverse().map(k => ({
    mesKey: k, label: _mesLabel(k), cuenta: cuentaPorMes[k],
  }));

  return {
    carpetas:            carpetas,
    meses:               meses,
    mesActual:           _yyyyMm(new Date()),
    vendedoresOficiales: VENDEDORES_OFICIALES,
    updatedAt:           new Date().toISOString(),
  };
}

function _yyyyMm(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

function _yyyyMmDd(d) {
  return _yyyyMm(d) + '-' + String(d.getDate()).padStart(2, '0');
}

function _mesLabel(yyyyMm) {
  const nombres = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
  const [y, m] = yyyyMm.split('-');
  return nombres[parseInt(m, 10) - 1] + ' ' + y;
}

// =======================================================================
// HELPERS
// =======================================================================

// Meses cortos en español (Sheets formatea las fechas así por defecto en es_AR
// cuando la columna no tiene formato custom: "27-feb", "4-may", etc).
const _MESES_CORTOS = {
  'ene':0, 'enero':0,
  'feb':1, 'febrero':1,
  'mar':2, 'marzo':2,
  'abr':3, 'abril':3,
  'may':4, 'mayo':4,
  'jun':5, 'junio':5,
  'jul':6, 'julio':6,
  'ago':7, 'agosto':7,
  'sep':8, 'sept':8, 'septiembre':8, 'set':8, 'setiembre':8,
  'oct':9, 'octubre':9,
  'nov':10, 'noviembre':10,
  'dic':11, 'diciembre':11
};

// Convierte un valor (raw o string) a Date. Soporta:
//   - Date nativo (cuando IMPORTRANGE preserva tipo)
//   - "dd/mm/yyyy" / "dd/mm/yy"
//   - "yyyy-mm-dd"
//   - "dd/mm" (sin año) → asume año actual
//   - "dd-mmm" o "dd-mmm-yy" (ej "27-feb", "4-may", "15-mar-26") → asume año actual si falta
function _parseFecha(raw, display) {
  if (raw instanceof Date && !isNaN(raw)) return raw;
  const s = String(display || raw || '').trim();
  if (!s) return null;

  // dd/mm/yyyy o dd/mm/yy
  let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m) {
    const y = m[3].length === 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10);
    const d = new Date(y, parseInt(m[2], 10) - 1, parseInt(m[1], 10));
    return isNaN(d) ? null : d;
  }

  // dd/mm (sin año) → asume año actual
  m = s.match(/^(\d{1,2})\/(\d{1,2})$/);
  if (m) {
    const y = new Date().getFullYear();
    const d = new Date(y, parseInt(m[2], 10) - 1, parseInt(m[1], 10));
    return isNaN(d) ? null : d;
  }

  // yyyy-mm-dd
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) {
    const d = new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10));
    return isNaN(d) ? null : d;
  }

  // dd-mmm (sin año) o dd-mmm-yy (ej "27-feb", "4-may", "15-mar-26")
  m = s.match(/^(\d{1,2})[-\/]([a-záéíóú]{3,12})(?:[-\/](\d{2,4}))?$/i);
  if (m) {
    const mesIdx = _MESES_CORTOS[m[2].toLowerCase()];
    if (typeof mesIdx === 'number') {
      const y = m[3]
        ? (m[3].length === 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10))
        : new Date().getFullYear();
      const d = new Date(y, mesIdx, parseInt(m[1], 10));
      return isNaN(d) ? null : d;
    }
  }

  return null;
}

function _isoDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}

// Col F: variantes detectadas en la planilla real:
//   - vacío                       → impaga
//   - Date nativo                 → pagada (con fecha)
//   - "PAGA" / "paga" / "pagado"  → pagada (sin fecha)
//   - "SI" / "si" / "sí"          → pagada (sin fecha)
//   - "27-feb" / "4-may" / "24/04" → pagada (con fecha, año actual)
//   - "dd/mm/yyyy"                → pagada (con fecha exacta)
//   - cualquier otra cosa         → 'otro' (cae a un badge gris)
function _parsePago(raw, display) {
  if (raw instanceof Date && !isNaN(raw)) {
    return { estado: 'pagada', fechaIso: _isoDate(raw) };
  }
  const s = String(display || '').trim();
  if (!s) return { estado: 'impaga', fechaIso: '' };
  if (/^pag(a|o|ad[oa]?)$/i.test(s) || /^s[ií]$/i.test(s)) {
    return { estado: 'pagada', fechaIso: '' };
  }
  const f = _parseFecha(raw, s);
  if (f) return { estado: 'pagada', fechaIso: _isoDate(f) };
  return { estado: 'otro', fechaIso: '' };
}

// Sheets, cuando la celda tiene formato %, devuelve raw=0.185 y display="18,50%".
// Sin formato %, raw=18.5 y display="18,5". Normalizamos siempre a "puntos %"
// (18.5, no 0.185) para que el frontend trabaje cómodo.
function _pctFromDisplay(displayStr, rawVal) {
  const s = String(displayStr || '').trim();
  if (s.indexOf('%') >= 0) {
    return toNumber(s);            // "18,50%" → 18.5
  }
  if (typeof rawVal === 'number') {
    return Math.abs(rawVal) <= 1.5 ? rawVal * 100 : rawVal;
  }
  return toNumber(s);
}

function toNumber(v) {
  if (v === '' || v == null) return 0;
  if (typeof v === 'number') return v;
  if (v instanceof Date) return 0;
  const s = String(v).replace(/[^\d.,-]/g, '');
  if (!s) return 0;
  const hasComma = s.indexOf(',') > -1;
  const hasDot   = s.indexOf('.') > -1;
  let n;
  if (hasComma && hasDot) {
    n = parseFloat(s.replace(/\./g, '').replace(',', '.'));
  } else if (hasComma) {
    n = parseFloat(s.replace(',', '.'));
  } else {
    n = parseFloat(s);
  }
  return isNaN(n) ? 0 : n;
}

// =======================================================================
// INCENTIVOS — condiciones comerciales VW por unidad
// =======================================================================
// Cruza BT del mes × patentamientos × stock (compras) para calcular cuánto
// debería cobrar TGA a fábrica. La regla del "100%" (CC 90 / 0.9) se aplica
// en el frontend (server siempre devuelve la base 90).
//
// Hojas en la espejo (las crea Fer manualmente con IMPORTRANGE):
//   actual_bt      → IMPORTRANGE de "Actual BT"     (mes vigente)
//   bt_anteriores  → IMPORTRANGE de "BT anteriores" (todos los meses cerrados,
//                    apilados, con col A = mes (fecha tipo 1/4/2026 = abril 26)
//
// Layout (madre y espejo idem):
//   bt_anteriores: A=mes(fecha) · B=modelo · U=CC 90 · Y=táctico · Z=whosale · AA=adic 1 · AB=adic 2
//   actual_bt:                    B=modelo · U=CC 90 · Y=táctico · Z=whosale · AA=adic 1 · AB=adic 2
//                                 (no tiene col A "mes" porque toda la hoja es del mes vigente)

function getIncentivos(params) {
  const mesKey = String(params.mes || _yyyyMm(new Date()));

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  // cc/condiciones comerciales por modelo desde Supabase (tabla incentivos),
  // NO de la BT espejo del Sheet (verificado 19-jun: coincide; donde difería el
  // Sheet estaba mal — Vento/Tiguan abril, Tera High/Outfit mayo ya corregido).
  const bt = _btDesdeSupabase(mesKey);
  if (!bt.encontrado) {
    return {
      mesKey,
      error: 'No encontré la hoja BT del mes. Esperaba "' + bt.nombreBuscado + '" o "actual_bt" en la espejo.',
    };
  }

  // 0) Pagos VW del mes (mapa serie → { tipo: monto sumado })
  const pagosPorSerie = _pagosPorSerieDelMes(ss, mesKey);

  // 1) Unidades patentadas del mes (no plan ahorro). Para el modelo usamos
  //    ventas (canónico por PV) y caemos a patentamientos si no matchea —
  //    el modelo en patentamientos a veces tiene typos por escritura manual.
  const pat = getPatentamientos();
  const vent = getVentasV2();   // PV → modelo desde Oversoft + meses congelados (ya no del Sheet)
  const modeloPorPv = {};
  for (const v of (vent.ventas || [])) {
    if (v.preventaNum) modeloPorPv[_normPv(v.preventaNum)] = String(v.modelo || '').trim();
  }

  // CC al 100% REAL por modelo (tabla "Performance Bonus" de la circular del
  // mes, cargada en Supabase como tipo='performance100', SIN iva). Hay modelos
  // "planos" (90% = 100%) que cambian mes a mes, por eso NO alcanza con ÷0,9.
  // Las filas vienen con nombre_corto; las unidades usan el nombre largo de la
  // BT → se traduce vía catalogo_modelos (nombre_corto → nombre_bt).
  // Si el mes no tiene filas, cc100Base queda 0 y el front cae a la estimación.
  const cc100PorModelo = {};
  try {
    const cien = _supaGet('/incentivos?select=nombre_corto,monto_siva&tipo=eq.performance100&mes=eq.' + mesKey);
    if (cien.length) {
      const btPorCorto = {};
      for (const c of _supaGet('/catalogo_modelos?select=nombre_corto,nombre_bt&activo=eq.true')) {
        if (c.nombre_corto && c.nombre_bt) btPorCorto[_normModeloKey(c.nombre_corto)] = c.nombre_bt;
      }
      for (const f of cien) {
        const monto = Number(f.monto_siva) || 0;
        cc100PorModelo[_normModeloKey(f.nombre_corto)] = monto;          // por si llega el corto
        const bt = btPorCorto[_normModeloKey(f.nombre_corto)];
        if (bt) cc100PorModelo[_normModeloKey(bt)] = monto;              // nombre largo BT
      }
    }
  } catch (e) {}

  // ── Táctico Amarok: régimen por fecha de FACTURA de compra (circular 55/26) ──
  // A partir del 06/05/26 bajó el precio de la Amarok (lista #887). Por eso el
  // táctico Amarok tiene DOBLE régimen: las unidades facturadas ANTES del 01/05
  // cobran el táctico de abril (circ 40, vigente hasta 31/05); las facturadas
  // DESDE el 01/05 cobran el reducido (circ 55). Como la conciliación mira el mes
  // de PATENTAMIENTO, una Amarok facturada en abril y patentada en mayo mostraba
  // "diferencia" fantasma (esperaba circ 55 pero VW pagó circ 40, correcto).
  // Solución: para Amarok, el táctico esperado se elige entre los regímenes
  // válidos (abril/mayo/junio) — el más cercano a lo pagado si ya cobró, o el del
  // mes actual si está pendiente. Los regímenes son los únicos valores legítimos,
  // así que un pago genuinamente mal hecho igual queda como diferencia.
  const _btMesCache = { [mesKey]: bt };
  function _btDeMes(m) {
    if (!_btMesCache[m]) { try { _btMesCache[m] = _btDesdeSupabase(m); } catch (e) { _btMesCache[m] = { porModelo: {} }; } }
    return _btMesCache[m];
  }
  const _mesesTacAmarok = ['2026-04', '2026-05', '2026-06'].filter(m => m >= '2026-04' && m <= mesKey);
  function _tacticoAmarokEsperado(modelo, tacticoBase, paidTac) {
    const key = _normModeloKey(modelo);
    const cands = [];
    for (const m of _mesesTacAmarok) {
      const ccm = (_btDeMes(m).porModelo || {})[key];
      if (ccm && ccm.tactico > 0) cands.push(ccm.tactico);
    }
    if (!cands.length) return tacticoBase;
    if (paidTac > 0) {  // ya cobró → el régimen que matchea lo pagado
      cands.sort((a, b) => Math.abs(a - paidTac) - Math.abs(b - paidTac));
      return cands[0];
    }
    return tacticoBase;  // pendiente → mes de patentamiento (sin dato de FC todavía)
  }

  const patDelMes = (pat.carpetas || []).filter(c =>
    c.mesKey === mesKey && c.tipoCarpetaCanon !== 'Plan ahorro'
  );
  const porUnidadPat = patDelMes.map(c => {
    const modeloVentas = c.pv ? (modeloPorPv[_normPv(c.pv)] || '') : '';
    const modelo = modeloVentas || c.modelo || '';
    const cc = bt.porModelo[_normModeloKey(modelo)] || null;
    const paid = pagosPorSerie[c.serie] || {};
    // Amarok: el táctico va por régimen de fecha de factura (circ 55), no por el
    // mes de patentamiento. Resto de modelos: el del mes, como siempre.
    const tacticoEsp = (cc && /amarok/i.test(modelo))
      ? _tacticoAmarokEsperado(modelo, cc.tactico, paid.tactico || 0)
      : (cc ? cc.tactico : 0);
    return {
      num:       c.num,
      pv:        c.pv,
      serie:     c.serie,
      modelo:    modelo,                  // ← canónico desde ventas si existe
      modeloPat: c.modelo,                // patentamientos original (debug)
      dominio:   c.dominio,
      admin:     c.admin,
      vendedor:  c.vendedor,
      fechaPat:  c.fechaPatStr || c.fechaPatIso,
      // valores BASE (90%). El frontend aplica /0.9 al cc90 cuando toggle 100%.
      // cc90Base = SIN iva (col U); cc90ConIva = CON iva (col V). La conciliación
      // se hace en c/IVA porque las NC de VW liquidan con IVA (ratio 1,21 autos /
      // 1,105 pickups), igual que táctico y whosale.
      cc90Base:    cc ? cc.cc90 : 0,
      cc90ConIva:  cc ? (cc.cc90Iva || 0) : 0,
      // CC 100% real de la circular (SIN iva; el front lo lleva a c/IVA con el
      // ratio V/U del modelo). 0 = sin dato → el front estima ÷0,9.
      cc100Base:   cc100PorModelo[_normModeloKey(modelo)] || 0,
      tactico:     tacticoEsp,
      adicional1:  cc ? cc.adicional1 : 0,
      adicional2:  cc ? cc.adicional2 : 0,
      sinCC:       !cc,
      pagado: {
        cc90:       paid.cc90       || 0,
        tactico:    paid.tactico    || 0,
        adicional1: paid.adicional1 || 0,
        adicional2: paid.adicional2 || 0,
        whosale:    paid.whosale    || 0,
      },
    };
  });

  // 2) Unidades compradas en el mes (col B "fecha fc"). Aplica a todas, sin
  //    importar plan ahorro.
  const compras = _readComprasDelMes(ss, mesKey);
  const porUnidadCompra = compras.map(u => {
    const cc = bt.porModelo[_normModeloKey(u.modelo)] || null;
    const paid = pagosPorSerie[u.serie] || {};
    return {
      serie:      u.serie,
      modelo:     u.modelo,
      fechaFc:    u.fechaFcStr,
      fechaFcIso: u.fechaFcIso,
      whosale:    cc ? cc.whosale : 0,
      sinCC:      !cc,
      pagado: {
        whosale: paid.whosale || 0,
      },
    };
  });

  // 3) Lista de modelos en BT que no encontraron unidades, y modelos en
  //    patentamientos/stock que no matchearon BT — útil para Fer afinar nombres.
  const modelosSinCCPat = Array.from(new Set(porUnidadPat.filter(x => x.sinCC).map(x => x.modelo)));
  const modelosSinCCCom = Array.from(new Set(porUnidadCompra.filter(x => x.sinCC).map(x => x.modelo)));

  return {
    mesKey,
    btHojaUsada: bt.nombreUsado,
    porUnidadPatentada: porUnidadPat,
    porUnidadComprada:  porUnidadCompra,
    modelosSinCC: { patentadas: modelosSinCCPat, compradas: modelosSinCCCom },
    modelosBT:    bt.porModelo,  // dict normKey → { modelo, cc90, tactico, whosale, adicional1, adicional2 }
    mesesDisponibles: _mesesConciliables(ss, pat),  // BT cargada ∪ meses con patentamientos
    updatedAt:    new Date().toISOString(),
  };
}

// Devuelve la lista de meses (YYYY-MM) que tienen BT cargada Y son posteriores
// o iguales al mes mínimo de patentamientos (no tiene sentido mostrar marzo
// si no tenemos patent/ventas de marzo para conciliar).
function _readMesesBT(ss) {
  const meses = new Set();
  const ahora = new Date();
  if (ss.getSheetByName('actual_bt')) meses.add(_yyyyMm(ahora));
  const sa = ss.getSheetByName('bt_anteriores');
  if (sa) {
    const lastRow = sa.getLastRow();
    if (lastRow >= 1) {
      const colA = sa.getRange(1, 1, lastRow, 1).getValues();
      for (const r of colA) {
        const d = _parseFecha(r[0], '');
        if (d) meses.add(_yyyyMm(d));
      }
    }
  }
  return Array.from(meses)
    .filter(m => m >= PATENTAMIENTOS_MES_MINIMO)
    .sort().reverse();
}

// Meses conciliables = (meses con BT cargada) ∪ (meses con patentamientos), todo
// desde PATENTAMIENTOS_MES_MINIMO en adelante y sin pasarse del mes vigente. Así
// un mes con patentadas pero cuya BT vive solo en su pestaña madre (ej. mayo,
// que no se apiló en "BT anteriores") igual aparece en el selector — el _readBT
// ya sabe ir a buscar esa BT a la madre.
function _mesesConciliables(ss, pat) {
  const meses = new Set(_readMesesBT(ss));
  const mesVigente = _yyyyMm(new Date());
  const carpetas = (pat && pat.carpetas) || [];
  for (const c of carpetas) {
    if (c.mesKey && c.mesKey >= PATENTAMIENTOS_MES_MINIMO && c.mesKey <= mesVigente) {
      meses.add(c.mesKey);
    }
  }
  return Array.from(meses).sort().reverse();
}

// Condiciones comerciales por modelo desde la tabla `incentivos` (Supabase),
// con la MISMA forma que _readBT (BT espejo del Sheet): porModelo[_normModeloKey]
// = { cc90 (perf s/iva), cc90Iva (perf c/iva), tactico, whosale, adicional1,
// adicional2 (todos c/iva) }. Reemplaza la lectura del Sheet en getIncentivos.
function _btDesdeSupabase(mesKey) {
  const cat = _supaGet('/catalogo_modelos?select=nombre_corto,nombre_bt&activo=eq.true');
  const ncToBt = {};
  for (const c of cat) ncToBt[c.nombre_corto] = c.nombre_bt || c.nombre_corto;
  const porNc = {};
  for (const r of _supaGet('/incentivos?select=nombre_corto,tipo,monto_siva,monto_civa&mes=eq.' + mesKey)) {
    if (!porNc[r.nombre_corto]) porNc[r.nombre_corto] = {};
    porNc[r.nombre_corto][r.tipo] = { siva: Number(r.monto_siva) || 0, civa: Number(r.monto_civa) || 0 };
  }
  const porModelo = {};
  for (const nc in porNc) {
    const s = porNc[nc];
    const obj = {
      modelo: ncToBt[nc] || nc,
      cc90:       (s.performance || {}).siva || 0,
      cc90Iva:    (s.performance || {}).civa || 0,
      tactico:    (s.tactico || {}).civa || 0,
      whosale:    (s.whosale || {}).civa || 0,
      adicional1: (s.adicional1 || {}).civa || 0,
      adicional2: (s.adicional2 || {}).civa || 0,
    };
    porModelo[_normModeloKey(ncToBt[nc] || nc)] = obj;   // por nombre_bt (como lo busca el patentamiento)
    porModelo[_normModeloKey(nc)] = obj;                 // y por nombre_corto, por las dudas
  }
  return { encontrado: true, nombreUsado: 'Supabase incentivos (' + mesKey + ')', porModelo: porModelo };
}

function _readBT(ss, mesKey) {
  // 1) Primero probamos bt_anteriores filtrado por col A = mes.
  const sa = ss.getSheetByName('bt_anteriores');
  if (sa) {
    const r = _readBTAnteriores(sa, mesKey);
    if (Object.keys(r.porModelo).length > 0) {
      return { encontrado: true, nombreUsado: 'bt_anteriores (' + mesKey + ')', porModelo: r.porModelo };
    }
  }

  // 2) Si NO es el mes vigente y bt_anteriores no lo tenía, buscamos la pestaña
  //    propia del mes en la planilla MADRE (ej. "Mayo 2026 BT"). Esto cubre el
  //    caso en que Fer todavía no apiló el mes en "BT anteriores": antes caía a
  //    actual_bt (mes vigente) y conciliaba el mes pasado con los CC de hoy.
  const mesVigente = _yyyyMm(new Date());
  if (mesKey !== mesVigente) {
    const m = _readBTMadre(mesKey);
    if (m && Object.keys(m.porModelo).length > 0) {
      return { encontrado: true, nombreUsado: m.nombreUsado, porModelo: m.porModelo };
    }
  }

  // 3) Fallback: actual_bt (mes vigente).
  const sh = ss.getSheetByName('actual_bt');
  if (!sh) return { encontrado: false, nombreBuscado: 'actual_bt o bt_anteriores con fila para ' + mesKey };

  const lastRow = sh.getLastRow();
  if (lastRow < 2) return { encontrado: true, nombreUsado: 'actual_bt', porModelo: {} };

  // IMPORTRANGE A2:AB60 → fila 1 espejo = header "modelos"; data desde fila 2.
  const data = sh.getRange(2, 1, lastRow - 1, 28).getValues();
  const porModelo = {};
  for (const r of data) {
    const modelo = String(r[1] || '').trim();  // B
    if (!modelo) continue;
    porModelo[_normModeloKey(modelo)] = {
      modelo:      modelo,
      cc90:        toNumber(r[20]),  // U  (CC 90% SIN iva)
      cc90Iva:     toNumber(r[21]),  // V  (CC 90% CON iva, ya con el % correcto: autos 21% / pickups 10,5%)
      tactico:     toNumber(r[24]),  // Y
      whosale:     toNumber(r[25]),  // Z
      adicional1:  toNumber(r[26]),  // AA
      adicional2:  toNumber(r[27]),  // AB
    };
  }
  return { encontrado: true, nombreUsado: 'actual_bt', porModelo };
}

// Lee la hoja consolidada bt_anteriores filtrando por col A = fecha cuyo mes
// matchea mesKey ('2026-04'). El usuario carga col A como "abril2026" y Sheets
// lo guarda como Date 1/4/2026.
function _readBTAnteriores(sh, mesKey) {
  const lastRow = sh.getLastRow();
  if (lastRow < 1) return { porModelo: {} };
  const data = sh.getRange(1, 1, lastRow, 28).getValues();
  const porModelo = {};
  for (const r of data) {
    const mesCelda = _parseFecha(r[0], '');
    if (!mesCelda) continue;
    if (_yyyyMm(mesCelda) !== mesKey) continue;
    const modelo = String(r[1] || '').trim();  // B
    if (!modelo) continue;
    porModelo[_normModeloKey(modelo)] = {
      modelo:      modelo,
      cc90:        toNumber(r[20]),  // U  (CC 90% SIN iva)
      cc90Iva:     toNumber(r[21]),  // V  (CC 90% CON iva, ya con el % correcto: autos 21% / pickups 10,5%)
      tactico:     toNumber(r[24]),  // Y
      whosale:     toNumber(r[25]),  // Z
      adicional1:  toNumber(r[26]),  // AA
      adicional2:  toNumber(r[27]),  // AB
    };
  }
  return { porModelo };
}

// Lee la BT de un mes NO vigente desde su pestaña propia en la planilla madre
// (ej. "Mayo 2026 BT"). La espejo puede openById la madre porque ya tiene acceso
// por los IMPORTRANGE. En la madre la pestaña tiene fila 1 = título, fila 2 =
// header ("Modelos"), datos desde fila 3. Columnas idénticas a Actual BT:
//   B=1 modelo · U=20 cc90 · Y=24 táctico · Z=25 whosale · AA=26 adic1 · AB=27 adic2
function _readBTMadre(mesKey) {
  const [y, m] = mesKey.split('-');
  const nombres = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
  const mesNom = nombres[parseInt(m, 10) - 1];
  if (!mesNom) return null;
  const yy = String(y).slice(-2);
  // Probamos varios formatos de nombre porque Fer no es consistente
  // ("Mayo 2026 BT" vs "Marzo 26 BT" vs "Febrero 26 BT").
  const candidatos = [
    mesNom + ' ' + y + ' BT',
    mesNom + ' ' + yy + ' BT',
    mesNom + ' BT',
    mesNom + ' ' + y,
    mesNom + ' ' + yy,
  ];
  let ss;
  try { ss = SpreadsheetApp.openById(MADRE_ID); } catch (e) { return null; }
  let sh = null, usado = '';
  for (const nom of candidatos) {
    sh = ss.getSheetByName(nom);
    if (sh) { usado = nom; break; }
  }
  if (!sh) return null;
  const lastRow = sh.getLastRow();
  if (lastRow < 3) return { nombreUsado: 'madre:' + usado, porModelo: {} };
  // Desde fila 3 (1 título + 1 header), hasta col AB (28 cols).
  const data = sh.getRange(3, 1, lastRow - 2, 28).getValues();
  const porModelo = {};
  for (const r of data) {
    const modelo = String(r[1] || '').trim();  // B
    if (!modelo) continue;
    porModelo[_normModeloKey(modelo)] = {
      modelo:      modelo,
      cc90:        toNumber(r[20]),  // U  (CC 90% SIN iva)
      cc90Iva:     toNumber(r[21]),  // V  (CC 90% CON iva, ya con el % correcto: autos 21% / pickups 10,5%)
      tactico:     toNumber(r[24]),  // Y
      whosale:     toNumber(r[25]),  // Z
      adicional1:  toNumber(r[26]),  // AA
      adicional2:  toNumber(r[27]),  // AB
    };
  }
  return { nombreUsado: 'madre:' + usado, porModelo };
}

function _readComprasDelMes(ss, mesKey) {
  const sh = ss.getSheetByName('stock') || ss.getSheets()[0];
  if (!sh) return [];
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return [];

  const range   = sh.getRange(1, 1, lastRow, 16);
  const display = range.getDisplayValues();
  const raw     = range.getValues();

  const compras = [];
  for (let i = 0; i < raw.length; i++) {
    const drow = display[i];
    const rrow = raw[i];
    const serie = String(drow[0] || '').trim();
    if (!serie || /^serie$/i.test(serie)) continue;  // header o vacía
    const fechaFc = _parseFecha(rrow[1], drow[1]);
    if (!fechaFc) continue;
    if (_yyyyMm(fechaFc) !== mesKey) continue;
    compras.push({
      serie:      serie,
      fechaFcStr: String(drow[1] || '').trim(),
      fechaFcIso: _isoDate(fechaFc),
      modelo:     String(drow[2] || '').trim(),  // C "unidad" (modelo + versión)
    });
  }
  return compras;
}

// Normaliza el nombre del modelo para matching difuso entre BT/patent/stock.
// Quita acentos y lo lleva a UPPER, y además (3-jul-26) descarta los tokens que
// vienen desprolijos en los nombres de Oversoft y hacían caer unidades a "sin CC"
// aunque el modelo tuviera incentivo cargado: prefijo VW, año-modelo (MY25,
// MY25/26), generación (G1/G2/G3), la marca SE de serie especial (mismo precio e
// incentivo que la común) y TODO espacio/guión ("170 TSI"≡"170TSI",
// "Bi-Tono"≡"Bitono"≡"Bi Tono"). Se conserva el "+" para que las variantes
// "+ Pack Safe" sigan siendo claves distintas. Los mapas que usan esta clave se
// arman y se leen siempre en la misma ejecución, así que el cambio no rompe
// nada persistido; solo mejora el matcheo (aplica también a meses pasados).
function _normModeloKey(s) {
  return String(s || '').trim().toUpperCase()
    .replace(/[ÁÄÀÂ]/g,'A').replace(/[ÉËÈÊ]/g,'E').replace(/[ÍÏÌÎ]/g,'I')
    .replace(/[ÓÖÒÔ]/g,'O').replace(/[ÚÜÙÛ]/g,'U')
    .replace(/\bVW\b/g, '')
    .replace(/\bMY\s*\d{2}(\/\d{2})?\b/g, '')
    .replace(/\bG\d\b/g, '')
    .replace(/\bSE\b/g, '')
    .replace(/[^A-Z0-9+]/g, '');
}

// =======================================================================
// PAGOS VW — persistencia de las NCs parseadas desde los PDFs
// =======================================================================
// Guardamos en hoja "pagos_vw" de la espejo. Layout:
//   A nc_num · B fecha_nc · C serie · D vin · E modelo · F tipo_detectado
//   G monto_neto · H monto_total · I mes_incentivo · J texto_tipo · K importado_at
// Dedup por nc_num: si la NC ya está, se ignora (a menos que `forzar=true`).

const PAGOS_VW_HEADERS = [
  'nc_num', 'fecha_nc', 'serie', 'vin', 'modelo', 'tipo_detectado',
  'monto_neto', 'monto_total', 'mes_incentivo', 'texto_tipo', 'importado_at',
];

function _getPagosVWSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName('pagos_vw');
  if (!sh) {
    sh = ss.insertSheet('pagos_vw');
    sh.getRange(1, 1, 1, PAGOS_VW_HEADERS.length).setValues([PAGOS_VW_HEADERS]);
    sh.setFrozenRows(1);
  }
  return sh;
}

function getPagosVW(params) {
  // NCs de VW desde Supabase (tabla pagos_vw), ya no del Sheet.
  const mes = String(params.mes || '');
  const filtro = mes ? '&mes_incentivo=eq.' + encodeURIComponent(mes) : '';
  const pagos = _supaGet('/pagos_vw?select=' + PAGOS_VW_HEADERS.join(',') + filtro + '&limit=20000');
  return { pagos: pagos, total: pagos.length };
}

function savePagosVW(pagos) {
  if (!Array.isArray(pagos) || !pagos.length) return { guardados: 0, duplicados: 0 };
  // NCs ya existentes en Supabase (para reportar duplicados, igual que antes).
  const existentes = new Set();
  for (const r of _supaGet('/pagos_vw?select=nc_num&limit=20000')) existentes.add(String(r.nc_num).trim());
  const ahora = new Date().toISOString();
  const rows = [];
  let duplicados = 0;
  const vistos = new Set();
  for (const p of pagos) {
    const ncNum = String(p.ncNum || '').trim();
    if (!ncNum || vistos.has(ncNum)) continue;
    vistos.add(ncNum);
    if (existentes.has(ncNum)) { duplicados++; continue; }
    rows.push({
      nc_num: ncNum, fecha_nc: p.fechaNc || '', serie: String(p.serie || ''), vin: String(p.vin || ''),
      modelo: p.modelo || '', tipo_detectado: p.tipoDetectado || 'desconocido',
      monto_neto: Number(p.montoNeto) || 0, monto_total: Number(p.montoTotal) || 0,
      mes_incentivo: String(p.mesIncentivo || ''), texto_tipo: p.textoTipo || '', importado_at: ahora,
    });
  }
  if (rows.length) {
    const h = { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' };
    for (let i = 0; i < rows.length; i += 300) {
      const res = UrlFetchApp.fetch(SUPA_URL + '/pagos_vw?on_conflict=nc_num', { method: 'post', headers: h, payload: JSON.stringify(rows.slice(i, i + 300)), muteHttpExceptions: true });
      if (res.getResponseCode() >= 300) return { error: 'guardar falló: ' + res.getContentText().slice(0, 200), guardados: i };
    }
  }
  try { CacheService.getScriptCache().removeAll(['incentivos_', 'incentivos__']); } catch (e) {}
  return { guardados: rows.length, duplicados: duplicados, total: existentes.size + rows.length };
}

function deletePagoVW(ncNum) {
  const sh = _getPagosVWSheet();
  const lastRow = sh.getLastRow();
  if (lastRow < 2 || !ncNum) return { eliminado: 0 };
  const nums = sh.getRange(2, 1, lastRow - 1, 1).getValues();
  let eliminado = 0;
  for (let i = nums.length - 1; i >= 0; i--) {
    if (String(nums[i][0] || '').trim() === String(ncNum).trim()) {
      sh.deleteRow(i + 2);
      eliminado++;
    }
  }
  return { eliminado };
}

// Devuelve { serie → { cc90, tactico, adicional1, adicional2, whosale } }
// con la suma de los pagos de cada tipo para esa serie en el mes_incentivo.
// Si una unidad cobra el mismo tipo en 2 NCs distintos, se suma.
function _pagosPorSerieDelMes(ss, mesKey) {
  // {serie: {tipo: monto_total sumado}} para el mes, desde Supabase (pagos_vw).
  // El param ss queda por compatibilidad de firma (ya no se usa el Sheet).
  const out = {};
  for (const r of _supaGet('/pagos_vw?select=serie,tipo_detectado,monto_total&mes_incentivo=eq.' + encodeURIComponent(mesKey) + '&limit=20000')) {
    const serie = String(r.serie || '').trim();
    const tipo  = String(r.tipo_detectado || '').trim();
    if (!serie || !tipo) continue;
    if (!out[serie]) out[serie] = {};
    out[serie][tipo] = (out[serie][tipo] || 0) + (Number(r.monto_total) || 0);
  }
  return out;
}

// =======================================================================
// OBJETIVOS DE PATENTAMIENTOS — clave/valor mesKey → objetivo
// =======================================================================
// VW reasigna objetivos periódicamente, por eso vivían en localStorage del
// browser. Mover a Sheets así editar desde la plataforma persiste para todos
// los usuarios y dispositivos (y resiste limpiar cache).
//
// Hoja "objetivos_pat" (autocreada). Columnas:
//   A mesKey ('YYYY-MM')   B objetivo (int)   C actualizado_at (ISO)
// Upsert por mesKey.

const OBJETIVOS_PAT_HEADERS = ['mesKey', 'objetivo', 'actualizado_at'];

function _getObjetivosPatSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName('objetivos_pat');
  if (!sh) {
    sh = ss.insertSheet('objetivos_pat');
    sh.getRange(1, 1, 1, OBJETIVOS_PAT_HEADERS.length).setValues([OBJETIVOS_PAT_HEADERS]);
    sh.setFrozenRows(1);
    // Forzar formato texto en col A así "2026-04" no se interpreta como resta.
    sh.getRange('A:A').setNumberFormat('@');
  }
  return sh;
}

// Objetivos de patentamiento por mes — ahora en Supabase (tabla objetivos_pat),
// ya no en la pestaña del Sheet.
function getObjetivosPat() {
  const objetivos = {};
  for (const r of _supaGet('/objetivos_pat?select=mes,objetivo')) {
    const v = Number(r.objetivo);
    if (/^\d{4}-\d{2}$/.test(r.mes) && !isNaN(v) && v >= 0) objetivos[r.mes] = v;
  }
  return { objetivos: objetivos, updatedAt: new Date().toISOString() };
}

function setObjetivoPat(body) {
  const mesKey = String(body.mesKey || '').trim();
  const valor = Number(body.valor);
  if (!/^\d{4}-\d{2}$/.test(mesKey)) return { error: 'mesKey inválido: ' + mesKey };
  if (isNaN(valor) || valor < 0) return { error: 'valor inválido: ' + body.valor };
  const h = { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' };
  const row = { mes: mesKey, objetivo: valor, actualizado_at: new Date().toISOString() };
  const res = UrlFetchApp.fetch(SUPA_URL + '/objetivos_pat?on_conflict=mes', { method: 'post', headers: h, payload: JSON.stringify([row]), muteHttpExceptions: true });
  if (res.getResponseCode() >= 300) return { error: 'guardar falló: ' + res.getContentText().slice(0, 200) };
  return { ok: true, mesKey: mesKey, valor: valor };
}

// =======================================================================
// OBJETIVOS DE COMPRAS — clave/valor mesKey → cantidad de unidades a comprar
// =======================================================================
// Mismo patrón que objetivos_pat. Antes vivía solo en localStorage del browser
// (gestion_objetivos_compras) → se perdía al cambiar de equipo/sesión.
//
// Hoja "objetivos_compras" (autocreada). Columnas:
//   A mesKey ('YYYY-MM')   B objetivo (int)   C actualizado_at (ISO)
// Upsert por mesKey.

const OBJETIVOS_COMPRAS_HEADERS = ['mesKey', 'objetivo', 'actualizado_at'];

function _getObjetivosComprasSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName('objetivos_compras');
  if (!sh) {
    sh = ss.insertSheet('objetivos_compras');
    sh.getRange(1, 1, 1, OBJETIVOS_COMPRAS_HEADERS.length).setValues([OBJETIVOS_COMPRAS_HEADERS]);
    sh.setFrozenRows(1);
    sh.getRange('A:A').setNumberFormat('@');  // '2026-04' como texto
  }
  return sh;
}

function getObjetivosCompras() {
  const sh = _getObjetivosComprasSheet();
  const lastRow = sh.getLastRow();
  const objetivos = {};
  if (lastRow >= 2) {
    const data = sh.getRange(2, 1, lastRow - 1, OBJETIVOS_COMPRAS_HEADERS.length).getValues();
    for (const r of data) {
      const mesKey = String(r[0] || '').trim();
      const valor = Number(r[1]);
      if (!/^\d{4}-\d{2}$/.test(mesKey)) continue;
      if (isNaN(valor) || valor < 0) continue;
      objetivos[mesKey] = valor;
    }
  }
  return { objetivos: objetivos, updatedAt: new Date().toISOString() };
}

function setObjetivoCompra(body) {
  const mesKey = String(body.mesKey || '').trim();
  const valor = Number(body.valor);
  if (!/^\d{4}-\d{2}$/.test(mesKey)) return { error: 'mesKey inválido: ' + mesKey };
  if (isNaN(valor) || valor < 0) return { error: 'valor inválido: ' + body.valor };

  const sh = _getObjetivosComprasSheet();
  const lastRow = sh.getLastRow();
  const ahora = new Date().toISOString();

  if (lastRow >= 2) {
    const keys = sh.getRange(2, 1, lastRow - 1, 1).getValues();
    for (let i = 0; i < keys.length; i++) {
      if (String(keys[i][0] || '').trim() === mesKey) {
        // "'" fuerza texto en col A (igual que el insert), si no el update se pierde al releer.
        sh.getRange(i + 2, 1, 1, OBJETIVOS_COMPRAS_HEADERS.length).setValues([["'" + mesKey, valor, ahora]]);
        return { ok: true, mesKey: mesKey, valor: valor, accion: 'update' };
      }
    }
  }
  sh.appendRow(["'" + mesKey, valor, ahora]);  // ' fuerza texto en col A
  return { ok: true, mesKey: mesKey, valor: valor, accion: 'insert' };
}

// =======================================================================
// REPARTO (precios) → comprado del mes EN CURSO no facturado todavía
// =======================================================================
// El "Reparto" vive en precios (tabla reparto_vw, base wjfgl): Fer marca ahí
// las unidades que le compra a VW. Para el avance del mes en la solapa Reparto
// de gestión sumamos esas marcas, PERO solo mientras NO estén en Oversoft:
// cuando la unidad aparece en Oversoft ya la cuenta la facturación (stock por
// fecha de FC), así que sacarla de acá evita el doble conteo. Cruce por VIN
// (= chasis). Devuelve la cantidad pendiente (marcadas y todavía sin Oversoft).
function getRepartoComprado() {
  var mesKey = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM');
  var rows = [];
  try {
    rows = _repartoRead('/reparto_vw?select=vin&periodo=eq.' + mesKey
      + '&estado_compra=eq.comprado') || [];
  } catch (e) {}
  var vins = rows.map(function (r) { return String(r.vin || '').trim().toUpperCase(); })
                 .filter(Boolean);
  if (!vins.length) return { mesKey: mesKey, pendientes: 0, vins: [] };

  // ¿Cuáles ya están en Oversoft? Esas NO se cuentan acá (las cuenta la FC).
  var h = { headers: { apikey: OVERSOFT_KEY, Authorization: 'Bearer ' + OVERSOFT_KEY }, muteHttpExceptions: true };
  var enOvs = {};
  for (var i = 0; i < vins.length; i += 60) {
    var lote = vins.slice(i, i + 60).map(function (s) { return '"' + s + '"'; }).join(',');
    var res = UrlFetchApp.fetch(OVERSOFT_URL + '/unidades?select=vin&vin=in.(' + encodeURIComponent(lote) + ')', h);
    if (res.getResponseCode() < 300) {
      JSON.parse(res.getContentText()).forEach(function (u) {
        enOvs[String(u.vin || '').trim().toUpperCase()] = true;
      });
    }
  }
  var pend = vins.filter(function (v) { return !enOvs[v]; });
  return { mesKey: mesKey, pendientes: pend.length, vins: pend };
}

// =======================================================================
// REPARTO VW — panel operativo de compra (movido desde precios.titogonzalez)
// =======================================================================
// VW manda por mail las unidades ofrecidas (una fila por VIN). Flujo:
//   pendiente → [Comprar] → comprado → aparece en Oversoft (cruce por VIN,
//   1-2 días vía Valeria) → [OK] → sale del reparto. Comprado y sin Oversoft a
//   2 días = alerta. Dedup por VIN. periodo = mes (la vista filtra el actual).
//   El estado_compra se PRESERVA al re-pegar (no va en el upsert).
// Tabla reparto_vw (wjfgl). Colores: reparto_colores. Lectura con anon
// (_supaGet); escritura con la service key (headers _repartoWHeaders, hW).

// Nombres de color "horneados": códigos de VW ya conocidos. El panel solo
// pregunta por códigos que no estén acá ni en reparto_colores. La DB pisa esto.
var REPARTO_COLORES_BASE = {
  '0Q0Q':'Blanco puro','0Q2T':'Blanco Cristal / Negro Universal','1B1B':'Beige Mojawe Metalizado',
  '1B2T':'Beige Mojawe Metalizado / Negro Profundo efecto perla','2R2R':'Gris Platino',
  '2RA1':'Gris platino / negro','2T2T':'Negro Profundo efecto perla','3X3X':'Gris Salvia',
  '3XA1':'Gris salvia techo negro','5T5T':'Azul Egeo','6K6K':'Rojo Sunset','6U6U':'Blanco Marfil',
  '6UA1':'Marfil / negro universal (bitono)','7Z7Z':'Plata Sirius','9711':'Gris Artico',
  '9728':'Gris Artico','A1A1':'Negro Universal','B4A1':'Blanco Cristal / Negro Universal',
  'B4B4':'Blanco Cristal','C2A1':'Gris volcán / Negro Universal','C2C2':'Gris Volcán','D7':'Azul',
  'D7A1':'Azul Turbo / Negro Universal','D7D7':'Azul Turbo','H7H7':'Azul Atlántico metalizado',
  'I8A1':'Titanio techo negro','I8I8':'Gris Titanio','K22T':'Plata pirita techo negro',
  'K2A1':'Plata Pirita / Negro','K2K2':'Plata Pirita','L0L0':'Rojo hypernova',
  'L4A1':'Azul con techo negro','L4L4':'Azul Malibu','R4A1':'gris Alba','R4R4':'gris alba',
  'U1U1':'Azul Pacifico','X3X3':'Gris Indy'
};

function _repartoPeriodo() { return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM'); }
function _repartoWHeaders() {
  var svc = PropertiesService.getScriptProperties().getProperty('SUPA_SERVICE');
  return { apikey: svc, Authorization: 'Bearer ' + svc, 'Content-Type': 'application/json' };
}
// reparto_vw / reparto_colores tienen RLS que bloquea la anon (precios las lee con
// service_role) → leemos con la service key, no con _supaGet (anon).
function _repartoRead(path) {
  var svc = PropertiesService.getScriptProperties().getProperty('SUPA_SERVICE');
  var res = UrlFetchApp.fetch(SUPA_URL + path, { headers: { apikey: svc, Authorization: 'Bearer ' + svc }, muteHttpExceptions: true });
  return res.getResponseCode() < 300 ? JSON.parse(res.getContentText()) : [];
}
// in.(...) para UrlFetchApp: SIN comillas (UrlFetchApp las rechaza) y encodeado.
// Los VIN/códigos son alfanuméricos, así que no necesitan comillas en PostgREST.
function _repartoInList(arr) { return arr.map(function (s) { return encodeURIComponent(String(s).trim()); }).join(','); }
// Codigo base de Oversoft/VW: el codigodecompra sin el sufijo de modelo-year. El
// modelo_codigo del reparto VW (ej. "5URTT4") es justamente la base del
// codigodecompra de Oversoft (ej. "5URTT4 MY27" / "CL24LZ 2026"). Cruzar por base
// aguanta MY nuevos que todavia no estan catalogados.
function _baseCod(c) {
  var s = String(c || '').trim().toUpperCase();
  s = s.replace(/\s+MY\s*\d{2,4}$/, '').replace(/\s+\d{4}$/, '');
  return s.trim();
}

// Réplica del _ntrim del motor (para cruzar por NOMBRE el reparto con ventas/stock).
function _repartoNtrim(s) {
  s = String(s || '').toLowerCase();
  s = s.replace(/bi[\s-]*tono/g, 'bitono').replace(/\b(vw|nuevo)\b/g, '').replace(/\bmtg([123])\b/g, 'mt');
  s = s.replace(/\bmy\s*2[0-9]\b/g, '').replace(/\b20[0-9][0-9]\b/g, '').replace(/\bg[123]\b/g, '');
  s = s.replace(/\bph[ag]\b/g, '').replace(/\bpl[a-z]\b/g, '').replace(/\b(se|cd|l)\b/g, '');  // PLJ/PLK/PLM = opcionales de Oversoft (nov-26)
  return s.replace(/[^a-z0-9]/g, '');
}

// =======================================================================
// STOCK VIRTUAL — unidades que YA compramos a VW pero que TODAVIA no figuran
// en Oversoft. Se cuentan como stock SOLO para los analisis internos:
// "Analisis de stock", la rotacion del Reparto y el stock por color del
// Reparto. NUNCA para la vista de vendedores (precios) ni para la solapa
// Stock/Stock. En cuanto el VIN aparece en Oversoft deja de contar como
// virtual (lo toma el stock fisico real).
//
// Son DOS fuentes, no una (dedup por SERIE, los ultimos 8 del VIN):
//   1) el reparto de VW marcado comprado/ok, y
//   2) lo que Monica carga en `compras_vw` — la MISMA fuente de la estadistica
//      "comprado" de arriba del Reparto.
// Hasta ago-26 miraba solo (1), asi que toda compra hecha fuera del mail de VW
// (cupo del zonal, corporativo, etc) no existia para la rotacion: 13 de las 44
// de agosto, entre ellas las 6 Tera Trend, mostraban Stock viejo y "Compr. mes"
// en 0 justo cuando se decide que reponer.
//
// Devuelve todo indexado por nombre_corto del catalogo:
//   byNc      : { nc -> cantidad }
//   colorByNc : { nc -> { nombreColor -> cantidad } }
//   chasisByNc: { nc -> [ {serie, color, dias, viejo, virtual:true} ] }
// =======================================================================
// Catalogo indexado por nombre normalizado: norm(nombre_corto | nombre_bt) -> nombre_corto.
function _catalogoPorNorm() {
  var out = {};
  try {
    _supaGet('/catalogo_modelos?select=nombre_corto,nombre_bt&activo=eq.true').forEach(function (c) {
      if (c.nombre_corto) out[_ntrim(c.nombre_corto)] = c.nombre_corto;
      if (c.nombre_bt) out[_ntrim(c.nombre_bt)] = c.nombre_corto;
    });
  } catch (e) {}
  return out;
}
// "agosto-26" (asi carga Monica `compras_vw.mes`) -> "2026-08".
function _cvwMesKey(mes) {
  var p = String(mes || '').toLowerCase().trim().split('-');
  var n = _MES_TXT_A_NUM[(p[0] || '').trim()];
  var yy = Number((p[1] || '').trim());
  return (n && yy) ? ((2000 + yy) + '-' + n) : '';
}
// compras_vw completo, una sola vez por ejecucion (lo piden el stock virtual y
// la columna "Compr. mes"; sin esto serian dos fetch por apertura del Reparto).
var _CVW_ROWS_CACHE = null;
function _cvwRows() {
  if (_CVW_ROWS_CACHE) return _CVW_ROWS_CACHE;
  try { _CVW_ROWS_CACHE = _supaGet('/compras_vw?select=serie,modelo_valeria,color,mes,fecha_fc,created_at') || []; }
  catch (e) { _CVW_ROWS_CACHE = []; }
  return _CVW_ROWS_CACHE;
}
// Compras de `compras_vw` de los meses pedidos ('YYYY-MM'), ya cruzadas contra el
// catalogo. Devuelve [{serie, nc, color, dias}].
function _comprasVwDeMeses(meses, catByNorm) {
  var quiero = {};
  (meses || []).forEach(function (m) { if (m) quiero[m] = true; });
  var now = Date.now(), out = [];
  _cvwRows().forEach(function (r) {
    var serie = String(r.serie || '').trim().toUpperCase();
    // "MAN-..." es un placeholder que se carga sin chasis: todavia no es una
    // compra real de VW, no puede sumar stock ni contar como comprada.
    if (!serie || serie.indexOf('MAN-') === 0) return;
    if (!quiero[_cvwMesKey(r.mes)]) return;
    var nc = catByNorm[_ntrim(r.modelo_valeria)];
    if (!nc) return;                                   // no matchea catalogo -> lo salteamos
    var f = r.fecha_fc || r.created_at;
    var d = f ? Math.floor((now - new Date(f).getTime()) / 86400000) : null;
    out.push({ serie: serie, nc: nc, color: String(r.color || '').trim() || '(sin color)', dias: d });
  });
  return out;
}
function _stockVirtualCompras() {
  var vacio = { byNc: {}, colorByNc: {}, chasisByNc: {} };
  var catByNorm = _catalogoPorNorm();

  // nombres de color (codigo VW -> nombre)
  var coloresDb = {};
  try { (_repartoRead('/reparto_colores?select=codigo,nombre') || []).forEach(function (c) { coloresDb[c.codigo] = c.nombre; }); } catch (e) {}
  var colores = Object.assign({}, REPARTO_COLORES_BASE, coloresDb);

  // Candidatas de las dos fuentes, dedup por serie (gana la primera vista: el
  // reparto, que trae el color como lo ofrecio VW).
  var now = Date.now();
  var cand = [], vistas = {};
  var push = function (serie, nc, colNom, dias) {
    if (!serie || !nc || vistas[serie]) return;
    vistas[serie] = true;
    cand.push({ serie: serie, nc: nc, color: colNom, dias: dias });
  };
  var rows = [];
  try { rows = _repartoRead('/reparto_vw?select=vin,descripcion,color_codigo,comprado_at,estado_compra&estado_compra=in.(comprado,ok)') || []; } catch (e) {}
  rows.forEach(function (r) {
    var vin = String(r.vin || '').toUpperCase();
    if (!vin) return;
    push(vin.slice(-8), catByNorm[_ntrim(r.descripcion)],
      colores[r.color_codigo] || r.color_codigo || '(sin color)',
      r.comprado_at ? Math.floor((now - new Date(r.comprado_at).getTime()) / 86400000) : null);
  });
  // Mes en curso + el anterior: es la ventana en la que una compra puede estar
  // cargada y todavia no haber entrado a Oversoft. Mas atras seria basura vieja.
  var d0 = new Date();
  var mesesCvw = [_yyyyMm(d0), _yyyyMm(new Date(d0.getFullYear(), d0.getMonth() - 1, 1))];
  _comprasVwDeMeses(mesesCvw, catByNorm).forEach(function (c) { push(c.serie, c.nc, c.color, c.dias); });
  if (!cand.length) return vacio;

  // Excluir las que YA estan en Oversoft: esas ya las cuenta el stock real. Se
  // cruza por SERIE (ultimos 8 del VIN) y no por VIN completo, asi tambien
  // captura las manuales (VIN sintetico "MAN-..." renombrado a la serie real):
  // para un VIN normal, slice(-8) == la serie de Oversoft.
  var enOv = {};
  var h = { headers: { apikey: OVERSOFT_KEY, Authorization: 'Bearer ' + OVERSOFT_KEY }, muteHttpExceptions: true };
  var series = cand.map(function (c) { return c.serie; });
  for (var i = 0; i < series.length; i += 60) {
    var lote = series.slice(i, i + 60).map(function (s) { return '"' + s + '"'; }).join(',');
    try {
      var res = UrlFetchApp.fetch(OVERSOFT_URL + '/unidades?select=serie&serie=in.(' + encodeURIComponent(lote) + ')', h);
      if (res.getResponseCode() < 300) JSON.parse(res.getContentText()).forEach(function (u) { enOv[String(u.serie || '').toUpperCase()] = true; });
    } catch (e) {}
  }

  var out = { byNc: {}, colorByNc: {}, chasisByNc: {} };
  cand.forEach(function (c) {
    if (enOv[c.serie]) return;                            // ya esta en Oversoft -> no es virtual
    out.byNc[c.nc] = (out.byNc[c.nc] || 0) + 1;
    if (!out.colorByNc[c.nc]) out.colorByNc[c.nc] = {};
    out.colorByNc[c.nc][c.color] = (out.colorByNc[c.nc][c.color] || 0) + 1;
    if (!out.chasisByNc[c.nc]) out.chasisByNc[c.nc] = [];
    out.chasisByNc[c.nc].push({ serie: c.serie, color: c.color, fechaRecepcion: null, dias: c.dias, viejo: (c.dias != null && c.dias > 90), virtual: true });
  });
  return out;
}

// Compradas del MES para la columna "Compr. mes" de la rotacion: union del
// reparto marcado comprado/ok + lo que Monica cargo en compras_vw con ese mes,
// dedup por SERIE. A diferencia del stock virtual, aca entran TAMBIEN las que ya
// estan en Oversoft: la pregunta es "cuantas compre este mes", no "cuantas faltan
// entrar". Indexado con la MISMA clave normalizada que usa el front para cruzar
// modelos (_repartoNtrim del nombre_corto = `modeloKey`) y por 'clave||colorNorm'.
function _repartoCompradasMes(items, mesKey, catByNorm) {
  var porModelo = {}, porColor = {}, vistas = {}, total = 0;
  var add = function (serie, modeloNom, colorNom) {
    if (serie) { if (vistas[serie]) return; vistas[serie] = true; }
    var nc = catByNorm[_ntrim(modeloNom)] || modeloNom;
    var k = _repartoNtrim(nc) || String(nc || '').trim();
    if (!k) return;
    total++;
    porModelo[k] = (porModelo[k] || 0) + 1;
    var ck = k + '||' + _stockColNorm(colorNom);
    porColor[ck] = (porColor[ck] || 0) + 1;
  };
  (items || []).forEach(function (i) {
    if (i.estado_compra !== 'comprado' && i.estado_compra !== 'ok') return;
    add(String(i.vin || '').toUpperCase().slice(-8), i.descripcion, i.color_nombre);
  });
  _comprasVwDeMeses([mesKey], catByNorm).forEach(function (c) { add(c.serie, c.nc, c.color); });
  return { porModelo: porModelo, porColor: porColor, total: total };
}

// Normaliza un nombre de color para cruzar dos sistemas de naming (Oversoft vs
// reparto): minusculas, sin acentos, solo alfanumerico.
function _stockColNorm(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
}
// Busca en un objeto {nombreColor: ...} la clave que normalice igual a `name`.
function _stockColKey(obj, name) {
  var n = _stockColNorm(name), keys = Object.keys(obj);
  for (var i = 0; i < keys.length; i++) if (_stockColNorm(keys[i]) === n) return keys[i];
  return null;
}

// Soporta DOS layouts del mail de VW:
//  - VIEJO (posicional): Canal | Zona | CE | CodModelo | MY | Familia | Descripcion | CodColor | Chasis | Comision | Status
//  - NUEVO (con header):  Origen | Numero de comision | AÑO | Chasis | Descripcion | Color exterior | MY | Zona | CE | Status
// El nuevo se detecta por su header (tiene "Chasis" en una columna distinta a la 9
// del viejo) y se mapea por NOMBRE de columna; si no hay ese header, cae al
// parser posicional de siempre (formato viejo) sin cambios.
function parseReparto(texto) {
  var lineas = String(texto || '').split(/\r?\n/);

  // ---- ¿Header del formato NUEVO? ----
  var colMap = null, headerIdx = -1;
  for (var i = 0; i < lineas.length; i++) {
    var hl = lineas[i].toLowerCase();
    if (hl.indexOf('chasis') < 0 || (hl.indexOf('origen') < 0 && hl.indexOf('comisi') < 0)) continue;
    var cells = lineas[i].split('\t').map(function (x) { return x.toLowerCase().trim(); });
    var byEq = function (tok) { for (var k = 0; k < cells.length; k++) if (cells[k] === tok) return k; return -1; };
    var byInc = function (tok) { for (var k = 0; k < cells.length; k++) if (cells[k].indexOf(tok) >= 0) return k; return -1; };
    var idxChasis = byInc('chasis'); if (idxChasis < 0) idxChasis = byEq('vin');
    if (idxChasis < 0 || idxChasis === 8) continue; // col 8 = lo trata el parser viejo
    colMap = {
      vin: idxChasis,
      canal: byInc('origen') >= 0 ? byInc('origen') : byInc('canal'),
      comision: byInc('comisi'),            // 1ra coincidencia = "Numero de comision"
      my: byEq('my'),
      descripcion: byInc('descrip'),
      color_codigo: byInc('color'),
      zona: byInc('zona'),
      centrega: byEq('ce'),
      status: byInc('status')
    };
    headerIdx = i;
    break;
  }

  var out = [], vistos = {};

  if (colMap) {
    var g = function (f, idx) { return (idx >= 0 && f[idx] != null) ? String(f[idx]).trim() : ''; };
    for (var n = 0; n < lineas.length; n++) {
      if (n === headerIdx || !lineas[n].trim()) continue;
      var fn = lineas[n].split('\t');
      var vinN = g(fn, colMap.vin).toUpperCase();
      if (!vinN || vinN.length < 11 || vinN === 'VIN' || vinN === 'CHASIS') continue;
      if (vistos[vinN]) continue;
      vistos[vinN] = true;
      var comN = Number(g(fn, colMap.comision).replace(/[^\d.-]/g, ''));
      out.push({
        canal: g(fn, colMap.canal), zona: g(fn, colMap.zona), centrega: g(fn, colMap.centrega),
        modelo_codigo: '', my: g(fn, colMap.my), familia: '',
        descripcion: g(fn, colMap.descripcion), color_codigo: g(fn, colMap.color_codigo),
        vin: vinN, comision: (isFinite(comN) && comN > 0) ? comN : null, status: g(fn, colMap.status)
      });
    }
    return out;
  }

  // ---- Formato VIEJO (posicional), sin cambios ----
  for (var j = 0; j < lineas.length; j++) {
    if (!lineas[j].trim()) continue;
    var f = lineas[j].split('\t').map(function (x) { return x.trim(); });
    if (f.length < 9) continue;
    if ((f[0] || '').toLowerCase() === 'canal') continue;
    var vin = (f[8] || '').toUpperCase();
    if (!vin || vin.length < 11 || vin === 'VIN') continue;
    if (vistos[vin]) continue;
    vistos[vin] = true;
    var com = Number((f[9] || '').replace(/[^\d.-]/g, ''));
    out.push({
      canal: f[0] || '', zona: f[1] || '', centrega: f[2] || '', modelo_codigo: f[3] || '',
      my: f[4] || '', familia: f[5] || '', descripcion: f[6] || '', color_codigo: f[7] || '',
      vin: vin, comision: (isFinite(com) && com > 0) ? com : null, status: f[10] || ''
    });
  }
  return out;
}

function cargarReparto(body) {
  var rows = parseReparto(body && body.texto);
  var periodo = _repartoPeriodo();
  if (!rows.length) return { ok: false, error: 'No se reconoció ninguna fila (¿pegaste la tabla con tabulaciones?)', nuevos: 0, total: 0, periodo: periodo };
  var vins = rows.map(function (r) { return r.vin; });
  var ya = {};
  try { (_repartoRead('/reparto_vw?select=vin&vin=in.(' + _repartoInList(vins) + ')') || []).forEach(function (r) { ya[r.vin] = true; }); } catch (e) {}
  var nuevos = rows.filter(function (r) { return !ya[r.vin]; }).length;
  var ahora = new Date().toISOString();
  var payload = rows.map(function (r) { return Object.assign({}, r, { periodo: periodo, actualizado_at: ahora }); });
  // NO incluimos estado_compra/comprado_at → se preservan en los repetidos.
  var res = UrlFetchApp.fetch(SUPA_URL + '/reparto_vw?on_conflict=vin', {
    method: 'post', headers: Object.assign(_repartoWHeaders(), { Prefer: 'resolution=merge-duplicates,return=minimal' }),
    payload: JSON.stringify(payload), muteHttpExceptions: true });
  if (res.getResponseCode() >= 300) return { ok: false, error: 'supa ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 160), nuevos: 0, total: rows.length, periodo: periodo };
  return { ok: true, nuevos: nuevos, total: rows.length, periodo: periodo };
}

// Marca unidades como ELEGIDAS (las quiero comprar, todavia sin confirmarle a VW).
// Paso intermedio entre pendiente y comprado: no siembra compras_vw ni cuenta
// como compra del mes; solo separa las que ya decidi en la seccion Elegidas.
function marcarElegido(body) {
  var vins = (body && body.vins) || [];
  if (!vins.length) return { ok: true };
  var res = UrlFetchApp.fetch(SUPA_URL + '/reparto_vw?vin=in.(' + _repartoInList(vins) + ')', {
    method: 'patch', headers: Object.assign(_repartoWHeaders(), { Prefer: 'return=minimal' }),
    payload: JSON.stringify({ estado_compra: 'elegida', comprado_at: null }), muteHttpExceptions: true });
  return res.getResponseCode() < 300 ? { ok: true } : { ok: false, error: 'supa ' + res.getResponseCode() };
}

function marcarComprado(body) {
  var vins = (body && body.vins) || [];
  if (!vins.length) return { ok: true };
  var res = UrlFetchApp.fetch(SUPA_URL + '/reparto_vw?vin=in.(' + _repartoInList(vins) + ')', {
    method: 'patch', headers: Object.assign(_repartoWHeaders(), { Prefer: 'return=minimal' }),
    payload: JSON.stringify({ estado_compra: 'comprado', comprado_at: new Date().toISOString() }), muteHttpExceptions: true });
  if (res.getResponseCode() >= 300) return { ok: false, error: 'supa ' + res.getResponseCode() };
  // Que aparezcan YA en Compras VW de Valeria, antes de entrar a Oversoft.
  var sembradas = 0;
  try { sembradas = _sembrarComprasVWdesdeReparto(vins); } catch (e) {}
  // Precio por chasis, listo ANTES de que la unidad entre a Oversoft. REGLA: si
  // no se eligió margen a mano, va el del Baratito de hoy + 2,5 puntos
  // (_repartoMargenExtra). Ver _sembrarPrecioUnidad.
  // Fer, 28-12-2026: "no quiero reglas, que siempre me pregunte". Al comprar, la
  // pantalla pregunta auto por auto: precio Baratito (no se guarda nada, sale al
  // precio del modelo) o un precio nuevo que escribe él (body.precios = {vin:
  // precio FINAL con FyF}). Ese precio queda FIJO en el chasis (gcia_pct null).
  var precios = 0;
  if (body && body.precios) {
    try { precios = _fijarPrecioUnidad(vins, body.precios, body.usuario); } catch (e) {}
  } else {
    try { precios = _sembrarPrecioUnidad(vins, (body && body.margenes) || {}, true); } catch (e) {}
  }
  return { ok: true, comprasVW: sembradas, preciosUnidad: precios };
}

// Precio FIJO por chasis elegido al comprar. Sin nota: lo que va en la fila lo ve
// el vendedor, y el porqué del precio es solo de Fer.
function _fijarPrecioUnidad(vins, precios, usuario) {
  var conPrecio = vins.filter(function (v) { return Number(precios[v]) > 0; });
  if (!conPrecio.length) return 0;
  var rows = _repartoRead('/reparto_vw?select=vin,descripcion,color_codigo&vin=in.(' + _repartoInList(conPrecio) + ')') || [];
  if (!rows.length) return 0;
  var coloresDb = {};
  try { (_repartoRead('/reparto_colores?select=codigo,nombre') || []).forEach(function (c) { coloresDb[c.codigo] = c.nombre; }); } catch (e) {}
  var colores = Object.assign({}, REPARTO_COLORES_BASE, coloresDb);
  var now = new Date().toISOString();
  var payload = rows.map(function (r) {
    return {
      serie: _serieDeVin(r.vin), vin: String(r.vin || '').toUpperCase(),
      modelo: String(r.descripcion || '').trim(),
      color: colores[r.color_codigo] || String(r.color_codigo || ''),
      gcia_pct: null, precio: Math.round(Number(precios[r.vin])), precio_calc_at: now,
      activo: true, origen: 'reparto', comprado_at: now, nota: null,
      updated_at: now, updated_by: String(usuario || 'compra reparto')
    };
  });
  var hh = { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' };
  var res = UrlFetchApp.fetch(SUPA_URL + '/portal_precios_unidad?on_conflict=serie', {
    method: 'post', headers: hh, payload: JSON.stringify(payload), muteHttpExceptions: true });
  return res.getResponseCode() < 300 ? payload.length : 0;
}

// ---------------------------------------------------------------------------
// MARGEN POR UNIDAD (pedido de Fer 22-sep-2026): al comprarle la unidad a VW se
// elige con qué margen se va a vender, y el precio de ESE chasis queda fijado
// antes de que entre a Oversoft. Se guarda el MARGEN (no el precio): el precio
// se recalcula con la lista/costo/incentivos vigentes, así la unidad no queda
// con el precio viejo cuando entra la lista del mes que viene.
// ---------------------------------------------------------------------------

// Precio (SIN FyF) que da un margen objetivo, invirtiendo _gciaVentaPct por
// bisección. No se despeja a mano a propósito: la fórmula tiene un max() (IIBB)
// y un salto en la comisión según el dto, así que el álgebra se rompe callada
// cuando cambia una de esas reglas; la bisección sigue la fórmula que haya.
// `sim` = {lista, costoRep, cc90Iva, otros, iva} del motor, donde `otros` viene
// como FRACCIÓN de la lista (no en pesos).
function _precioDeMargen(pctObj, sim) {
  if (!sim) return null;
  var lista = Number(sim.lista) || 0, costo = Number(sim.costoRep) || 0;
  var iva = Number(sim.iva) || 0.21, cc = Number(sim.cc90Iva) || 0;
  var otros = (Number(sim.otros) || 0) * lista;
  if (!(lista > 0)) return null;
  var neto = 1 / (1 + iva);
  var lo = costo * 0.5, hi = lista * 1.6;
  for (var i = 0; i < 200; i++) {
    var mid = (lo + hi) / 2;
    var y = _gciaVentaPct(mid, iva, lista, costo, cc, otros, false, neto);
    if (y === null || y < pctObj) lo = mid; else hi = mid;
  }
  return Math.round((lo + hi) / 2);
}

// Crea/actualiza el precio por chasis de las unidades recién compradas, con el
// margen que eligió Fer en el reparto. serie = últimos 8 del VIN (la misma que
// va a tener en Oversoft), así que cuando la unidad entra el precio ya está
// puesto y el vendedor la cotiza sola. Sin margen elegido no toca nada.
// Puntos de margen que se le suman al del Baratito cuando se compra un auto sin
// elegir nada a mano. Regla de Fer (22-sep-2026): "siempre 2,5% arriba del
// baratito actual". Se puede cambiar sin deploy con la clave `reparto_margen_extra`
// en app_config (en puntos: 2.5 = dos puntos y medio).
var REPARTO_MARGEN_EXTRA_DEFAULT = 0.025;
function _repartoReglaApagada() {
  try { return String(_appConfig_('reparto_margen_extra') || '').trim().replace(',', '.') === '0'; } catch (e) { return false; }
}

function _repartoMargenExtra() {
  try {
    var v = Number(String(_appConfig_('reparto_margen_extra') || '').replace(',', '.'));
    if (v > 0 && v < 60) return v / 100;
  } catch (e) {}
  return REPARTO_MARGEN_EXTRA_DEFAULT;
}

// usarDefault=true (al comprar): las unidades sin margen elegido a mano toman el
// margen del Baratito + los puntos de la regla. Con usarDefault=false (editar),
// un margen 0 significa "sacarle el precio propio" y no se siembra nada.
function _sembrarPrecioUnidad(vins, margenes, usarDefault) {
  if (!vins || !vins.length) return 0;
  margenes = margenes || {};
  var conMargen = usarDefault ? vins.slice() : vins.filter(function (v) { return Number(margenes[v]) > 0; });
  if (!conMargen.length) return 0;
  var rows = _repartoRead('/reparto_vw?select=vin,descripcion,color_codigo&vin=in.(' + _repartoInList(conMargen) + ')') || [];
  if (!rows.length) return 0;
  var coloresDb = {};
  try { (_repartoRead('/reparto_colores?select=codigo,nombre') || []).forEach(function (c) { coloresDb[c.codigo] = c.nombre; }); } catch (e) {}
  var colores = Object.assign({}, REPARTO_COLORES_BASE, coloresDb);
  // sim + margen de hoy por modelo, del motor (misma fuente que el panel de precios).
  var simByNorm = {}, gciaByNorm = {};
  try {
    var motor = _cached('motor', CACHE_TTL_SEC, false, getBaratitoMotor);
    (motor.modelos || []).forEach(function (m) {
      if (!m.sim) return;
      if (m.modelo) { simByNorm[_repartoNtrim(m.modelo)] = m.sim; gciaByNorm[_repartoNtrim(m.modelo)] = Number(m.gananciaPct) || 0; }
      if (m.nombreCorto) { simByNorm[_repartoNtrim(m.nombreCorto)] = m.sim; gciaByNorm[_repartoNtrim(m.nombreCorto)] = Number(m.gananciaPct) || 0; }
    });
  } catch (e) {}
  // Fer, 28-12-2026: "saca el precio especial en todas". Con reparto_margen_extra = 0 la
  // regla queda APAGADA: al comprar no se siembra precio propio y la unidad sale al precio
  // del modelo. Solo se guardan los margenes elegidos a mano.
  if (usarDefault && _repartoReglaApagada()) {
    usarDefault = false;
    conMargen = vins.filter(function (v) { return Number(margenes[v]) > 0; });
    if (!conMargen.length) return 0;
    rows = rows.filter(function (r) { return conMargen.indexOf(r.vin) >= 0; });
  }
  var extra = usarDefault ? _repartoMargenExtra() : 0;
  var now = new Date().toISOString();
  var payload = [];
  rows.forEach(function (r) {
    var clave = _repartoNtrim(r.descripcion);
    var pct = Number(margenes[r.vin]);
    // Sin margen elegido a mano: el del Baratito de hoy + los puntos de la regla.
    if (!(pct > 0) && usarDefault) {
      if (gciaByNorm[clave] === undefined) return;   // modelo sin armado de precios: no se inventa
      pct = gciaByNorm[clave] + extra;
    }
    var sim = simByNorm[clave];
    var vn = _precioDeMargen(pct, sim);
    if (!vn) return;   // sin modelo en el motor no hay con qué calcular: no se inventa
    // ⚠️ portal_precios_unidad.precio es el precio FINAL, con flete y formularios
    // (misma convención que portal_ofertas.oferta_fyf: el presupuesto lo usa tal
    // cual para pisar la oferta). _precioDeMargen devuelve el precio SIN FyF.
    var precio = vn + FYF;
    payload.push({
      serie: _serieDeVin(r.vin), vin: String(r.vin || '').toUpperCase(),
      modelo: String(r.descripcion || '').trim(),
      color: colores[r.color_codigo] || String(r.color_codigo || ''),
      gcia_pct: pct, precio: precio, precio_calc_at: now,
      activo: true, origen: 'reparto', comprado_at: now,
      updated_at: now, updated_by: 'reparto'
    });
  });
  if (!payload.length) return 0;
  var hh = { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' };
  var res = UrlFetchApp.fetch(SUPA_URL + '/portal_precios_unidad?on_conflict=serie', {
    method: 'post', headers: hh, payload: JSON.stringify(payload), muteHttpExceptions: true });
  return res.getResponseCode() < 300 ? payload.length : 0;
}

// Guardar el margen de VARIAS unidades ya compradas de una sola vez (mismo
// circuito que setMargenUnidad, pero sin una llamada por fila: el reparto se
// edita de a tandas). margenes = { vin: pct } — pct 0 saca el precio propio.
function setMargenesUnidad(body) {
  var margenes = (body && body.margenes) || {};
  var vins = Object.keys(margenes);
  if (!vins.length) return { ok: true, guardados: 0, sacados: 0 };
  var poner = {}, sacar = [];
  vins.forEach(function (v) {
    var pct = Number(margenes[v]);
    if (pct > 0) poner[v] = pct; else sacar.push(v);
  });
  var guardados = 0;
  if (Object.keys(poner).length) {
    try { guardados = _sembrarPrecioUnidad(Object.keys(poner), poner); } catch (e) { return { ok: false, error: String(e) }; }
  }
  if (sacar.length) {
    var series = sacar.map(function (v) { return _serieDeVin(v); });
    var hh = { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY, 'Content-Type': 'application/json', Prefer: 'return=minimal' };
    var res = UrlFetchApp.fetch(SUPA_URL + '/portal_precios_unidad?serie=in.(' + _repartoInList(series) + ')', {
      method: 'patch', headers: hh,
      payload: JSON.stringify({ activo: false, updated_at: new Date().toISOString(), updated_by: 'reparto' }), muteHttpExceptions: true });
    if (res.getResponseCode() >= 300) return { ok: false, error: 'supa ' + res.getResponseCode() };
  }
  // Si alguna pedía margen y no se pudo calcular (modelo sin lista en el motor),
  // se avisa en vez de decir que se guardó todo.
  var faltaron = Object.keys(poner).length - guardados;
  return { ok: true, guardados: guardados, sacados: sacar.length, faltaron: faltaron > 0 ? faltaron : 0 };
}

// Cambiar (o sacar) el margen de una unidad ya comprada, desde el reparto.
// pct vacío/0 = se saca el precio especial y la unidad vuelve al precio del modelo.
function setMargenUnidad(body) {
  var vin = String((body && body.vin) || '').trim().toUpperCase();
  if (!vin) return { ok: false, error: 'falta vin' };
  var pct = Number(body && body.pct);
  var serie = _serieDeVin(vin);
  var hh = { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY, 'Content-Type': 'application/json', Prefer: 'return=minimal' };
  if (!(pct > 0)) {
    var del = UrlFetchApp.fetch(SUPA_URL + '/portal_precios_unidad?serie=eq.' + encodeURIComponent(serie), {
      method: 'patch', headers: hh, payload: JSON.stringify({ activo: false, updated_at: new Date().toISOString(), updated_by: 'reparto' }), muteHttpExceptions: true });
    return del.getResponseCode() < 300 ? { ok: true, sacado: true } : { ok: false, error: 'supa ' + del.getResponseCode() };
  }
  var marg = {}; marg[vin] = pct;
  var n = 0;
  try { n = _sembrarPrecioUnidad([vin], marg); } catch (e) { return { ok: false, error: String(e) }; }
  return n ? { ok: true } : { ok: false, error: 'no se pudo calcular el precio (modelo sin lista en el motor)' };
}

// serie = últimos 8 del VIN (ej 8AWJD62H6TA012322 → TA012322); así matchea la
// serie de Oversoft cuando la unidad entra, y concilia por serie en Compras VW.
function _serieDeVin(vin) {
  var s = String(vin || '').trim().toUpperCase();
  return s.length >= 8 ? s.slice(-8) : s;
}
// periodo "2026-06" → "junio-26" (formato mes de compras_vw).
function _mesNombrePeriodo(periodo) {
  var m = String(periodo || '').match(/^(\d{4})-(\d{2})/);
  if (!m) return '';
  var nombres = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
  return nombres[parseInt(m[2], 10) - 1] + '-' + m[1].slice(-2);
}
// Crea/asegura filas en compras_vw para los VIN comprados en reparto. serie =
// últimos 8 del VIN; modelo/color = los de VW (default). El modelo/color de
// Oversoft pisa al conciliar. NO pisa filas existentes (ignore-duplicates), así
// no borra lo que Valeria ya cargó (factura, vto, bruto). Devuelve cuántas mandó.
function _sembrarComprasVWdesdeReparto(vins) {
  if (!vins || !vins.length) return 0;
  var rows = _repartoRead('/reparto_vw?select=vin,descripcion,my,familia,color_codigo,periodo&vin=in.(' + _repartoInList(vins) + ')') || [];
  if (!rows.length) return 0;
  var coloresDb = {};
  try { (_repartoRead('/reparto_colores?select=codigo,nombre') || []).forEach(function (c) { coloresDb[c.codigo] = c.nombre; }); } catch (e) {}
  var colores = Object.assign({}, REPARTO_COLORES_BASE, coloresDb);
  var now = new Date().toISOString();
  var payload = rows.map(function (r) {
    var serie = _serieDeVin(r.vin);
    var desc = String(r.descripcion || '').trim();
    var my = String(r.my || '').replace(/^my/i, '').trim();
    if (/^20\d\d$/.test(my)) my = my.slice(-2);   // "2026" → "26"
    var modelo = ('VW ' + desc + (my ? ' MY' + my : '')).replace(/\s+/g, ' ').trim();
    return {
      serie: serie, mes: _mesNombrePeriodo(r.periodo),
      modelo_valeria: modelo, color: colores[r.color_codigo] || String(r.color_codigo || ''),
      conciliado: false, updated_at: now, updated_by: 'reparto'
    };
  }).filter(function (x) { return x.serie; });
  if (!payload.length) return 0;
  var hh = { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY, 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=minimal' };
  var r2 = UrlFetchApp.fetch(SUPA_URL + '/compras_vw?on_conflict=serie', { method: 'post', headers: hh, payload: JSON.stringify(payload), muteHttpExceptions: true });
  try { _cacheDrop('comprasvw'); } catch (e) {}
  return (r2.getResponseCode() < 300) ? payload.length : 0;
}
function desmarcarComprado(body) {
  var vin = String((body && body.vin) || '').trim().toUpperCase();
  if (!vin) return { ok: false, error: 'falta vin' };
  var res = UrlFetchApp.fetch(SUPA_URL + '/reparto_vw?vin=eq.' + encodeURIComponent(vin), {
    method: 'patch', headers: Object.assign(_repartoWHeaders(), { Prefer: 'return=minimal' }),
    payload: JSON.stringify({ estado_compra: 'pendiente', comprado_at: null }), muteHttpExceptions: true });
  return res.getResponseCode() < 300 ? { ok: true } : { ok: false, error: 'supa ' + res.getResponseCode() };
}
function darOkReparto(body) {
  var vin = String((body && body.vin) || '').trim().toUpperCase();
  if (!vin) return { ok: false, error: 'falta vin' };
  var res = UrlFetchApp.fetch(SUPA_URL + '/reparto_vw?vin=eq.' + encodeURIComponent(vin), {
    method: 'patch', headers: Object.assign(_repartoWHeaders(), { Prefer: 'return=minimal' }),
    payload: JSON.stringify({ estado_compra: 'ok' }), muteHttpExceptions: true });
  if (res.getResponseCode() >= 300) return { ok: false, error: 'supa ' + res.getResponseCode() };
  // Dar OK = ya conciliado con Oversoft → marco la compra como conciliada para que
  // en Compras VW tome modelo/color de Oversoft en vez del default de VW.
  try {
    var hh = { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY, 'Content-Type': 'application/json', Prefer: 'return=minimal' };
    UrlFetchApp.fetch(SUPA_URL + '/compras_vw?serie=eq.' + encodeURIComponent(_serieDeVin(vin)), {
      method: 'patch', headers: hh, payload: JSON.stringify({ conciliado: true }), muteHttpExceptions: true });
    _cacheDrop('comprasvw');
  } catch (e) {}
  return { ok: true };
}

// Deshacer una confirmación: vuelve de 'ok' a 'comprado' (a la sección
// "Comprado · a conciliar"). No toca la conciliación de compras_vw.
function reabrirReparto(body) {
  var vin = String((body && body.vin) || '').trim().toUpperCase();
  if (!vin) return { ok: false, error: 'falta vin' };
  var res = UrlFetchApp.fetch(SUPA_URL + '/reparto_vw?vin=eq.' + encodeURIComponent(vin), {
    method: 'patch', headers: Object.assign(_repartoWHeaders(), { Prefer: 'return=minimal' }),
    payload: JSON.stringify({ estado_compra: 'comprado' }), muteHttpExceptions: true });
  return res.getResponseCode() < 300 ? { ok: true } : { ok: false, error: 'supa ' + res.getResponseCode() };
}

// ALTA MANUAL en el reparto: unidades que Fer arregla directo con el zonal (sin
// esperar el mail de VW y sin chasis todavía). Crea la fila en reparto_vw ya en
// estado 'comprado' (cuenta como compra del mes) con un VIN sintético "MAN-xxxx",
// y SIEMBRA compras_vw con esa misma serie para que le aparezca YA a Valeria
// (🟡 sin Oversoft). Cuando le llega la factura, Valeria carga el chasis real
// con setSerieCompra (renombra la serie → concilia normal por serie con Oversoft).
function agregarUnidadManual(body) {
  // el dropdown del front trae el nombre del motor con prefijo "VW " → lo saco para
  // no duplicarlo (modelo_valeria ya antepone "VW ") y dejar la descripcion como en
  // el mail de VW ("Tera Trend MSI MT"), que ademas matchea mejor el catalogo.
  var desc = String((body && body.descripcion) || '').trim().replace(/^VW\s+/i, '');
  var familia = String((body && body.familia) || '').trim();
  var colorCod = String((body && body.color_codigo) || '').trim();
  if (!desc) return { ok: false, error: 'Falta el modelo' };
  if (!colorCod) return { ok: false, error: 'Falta el color' };
  var periodo = _repartoPeriodo();
  var id = 'MAN-' + Utilities.getUuid().replace(/-/g, '').slice(0, 8).toUpperCase();
  var now = new Date().toISOString();
  // 1) reparto_vw — comprado, manual (VIN sintético)
  var row = {
    vin: id, canal: '', zona: '', centrega: '3079',
    modelo_codigo: '', my: '', familia: familia, descripcion: desc,
    color_codigo: colorCod, comision: null, status: 'Manual (sin chasis)',
    periodo: periodo, estado_compra: 'comprado', comprado_at: now, actualizado_at: now
  };
  var r1 = UrlFetchApp.fetch(SUPA_URL + '/reparto_vw', {
    method: 'post', headers: Object.assign(_repartoWHeaders(), { Prefer: 'return=minimal' }),
    payload: JSON.stringify(row), muteHttpExceptions: true });
  if (r1.getResponseCode() >= 300) return { ok: false, error: 'reparto ' + r1.getResponseCode() + ': ' + r1.getContentText().slice(0, 150) };
  // 2) compras_vw — pendiente de chasis (serie = id sintético)
  var coloresDb = {};
  try { (_repartoRead('/reparto_colores?select=codigo,nombre') || []).forEach(function (c) { coloresDb[c.codigo] = c.nombre; }); } catch (e) {}
  var colores = Object.assign({}, REPARTO_COLORES_BASE, coloresDb);
  var compra = {
    serie: id, mes: _mesNombrePeriodo(periodo),
    modelo_valeria: ('VW ' + desc).replace(/\s+/g, ' ').trim(),
    color: colores[colorCod] || colorCod,
    conciliado: false, updated_at: now, updated_by: 'reparto-manual'
  };
  var hh = { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY, 'Content-Type': 'application/json', Prefer: 'return=minimal' };
  UrlFetchApp.fetch(SUPA_URL + '/compras_vw', { method: 'post', headers: hh, payload: JSON.stringify(compra), muteHttpExceptions: true });
  try { _cacheDrop('comprasvw'); } catch (e) {}
  // 3) precio de la unidad: misma regla que cualquier compra (Baratito + 2,5 pts).
  // La serie es el id sintético MAN-*; cuando Valeria carga el chasis real, se
  // renombra la fila de compras_vw pero el precio queda colgado del MAN- viejo,
  // así que acá NO se siembra: se hace al pasar el chasis (setSerieCompra).
  return { ok: true, id: id };
}

// Valeria carga el CHASIS de una unidad manual (serie "MAN-xxxx" → chasis real).
// Acepta el chasis (8) o el VIN completo: la serie de compras_vw se setea a los
// últimos 8 (matchea Oversoft) y el VIN del reparto a lo tipeado. Renombra la
// PK serie en compras_vw y el VIN en reparto_vw, así desde ahí concilian solos.
function setSerieCompra(body) {
  var oldS = String((body && body.serie) || '').trim().toUpperCase();
  var raw = String((body && body.chasis) || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!oldS) return { ok: false, error: 'falta serie origen' };
  if (!raw) return { ok: false, error: 'falta el chasis' };
  var serie8 = raw.length >= 8 ? raw.slice(-8) : raw;
  if (serie8 === oldS) return { ok: true, serie: serie8 };
  try {
    var ex = _supaGet('/compras_vw?select=serie&serie=eq.' + encodeURIComponent(serie8)) || [];
    if (ex.length) return { ok: false, error: 'Ya existe una compra con la serie ' + serie8 };
  } catch (e) {}
  var hh = { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY, 'Content-Type': 'application/json', Prefer: 'return=minimal' };
  var rc = UrlFetchApp.fetch(SUPA_URL + '/compras_vw?serie=eq.' + encodeURIComponent(oldS), {
    method: 'patch', headers: hh,
    payload: JSON.stringify({ serie: serie8, updated_at: new Date().toISOString(), updated_by: String((body && body.usuario) || '') }),
    muteHttpExceptions: true });
  if (rc.getResponseCode() >= 300) return { ok: false, error: 'compras ' + rc.getResponseCode() + ': ' + rc.getContentText().slice(0, 150) };
  var newVin = raw.length >= 12 ? raw : serie8;
  try {
    UrlFetchApp.fetch(SUPA_URL + '/reparto_vw?vin=eq.' + encodeURIComponent(oldS), {
      method: 'patch', headers: Object.assign(_repartoWHeaders(), { Prefer: 'return=minimal' }),
      payload: JSON.stringify({ vin: newVin, status: 'Manual' }), muteHttpExceptions: true });
  } catch (e) {}
  // Recién ahora la unidad manual tiene chasis real: se le pone el precio con la
  // regla (Baratito + 2,5 pts), como cualquier compra. Antes no se podía, porque
  // la serie era el id sintético MAN-*.
  try { _sembrarPrecioUnidad([newVin], {}, true); } catch (e) {}
  try { _cacheDrop('comprasvw'); } catch (e) {}
  return { ok: true, serie: serie8 };
}

function guardarColoresReparto(body) {
  var entries = (body && body.entries) || [];
  var aGuardar = [], aBorrar = [];
  entries.forEach(function (e) {
    var cod = String(e.codigo || '').trim(), nom = String(e.nombre || '').trim();
    if (!cod) return;
    if (nom) aGuardar.push({ codigo: cod, nombre: nom, actualizado_at: new Date().toISOString() });
    else aBorrar.push(cod);
  });
  if (aBorrar.length) {
    var rd = UrlFetchApp.fetch(SUPA_URL + '/reparto_colores?codigo=in.(' + _repartoInList(aBorrar) + ')',
      { method: 'delete', headers: _repartoWHeaders(), muteHttpExceptions: true });
    if (rd.getResponseCode() >= 300) return { ok: false, error: 'supa del ' + rd.getResponseCode() };
  }
  if (aGuardar.length) {
    var ru = UrlFetchApp.fetch(SUPA_URL + '/reparto_colores?on_conflict=codigo',
      { method: 'post', headers: Object.assign(_repartoWHeaders(), { Prefer: 'resolution=merge-duplicates,return=minimal' }), payload: JSON.stringify(aGuardar), muteHttpExceptions: true });
    if (ru.getResponseCode() >= 300) return { ok: false, error: 'supa up ' + ru.getResponseCode() };
  }
  return { ok: true };
}

// Reparto del mes (incluye los OK/confirmados, que el panel muestra en su propia
// sección y siguen contando) enriquecido con cruce Oversoft + nombres de color
// + ventas/stock por modelo (motor). Lo consume el panel operativo de gestión.
// Equipamiento distinto POR CHASIS segun las circulares de producto de VW (Fer, 30-12-2026:
// "NECESITO SABER ESTAS COSAS ANTES DE COMPRAR LAS UNIDADES NO CUANDO YA LAS COMPRE").
// Gemelo de portal-precios/src/lib/equipamientoEspecial.ts: si cambia una regla, cambiar las dos.
// VW marca los lotes especiales con "SE" en la descripcion y un paquete de 3 letras en el codigo.
//  C98/25: PLJ/PLK/PLM (Gris Volcan) · C22/26: PLR/PLS/PHH · C146/26: auxilio de aleacion Comfortline MY27.
var EQUIP_IMG_BASE = 'https://precios.titogonzalez.online/equipamiento/';
var EQUIP_PAQ = {
  PLJ: { titulo: 'Llantas Aragua 17" (lote especial)', detalle: 'Amarok Comfortline V6 SE: lote Gris Volcan con llantas Aragua 17" en vez de las de serie. Mismo precio.', img: 'aragua17.jpg', circular: 'C98/25' },
  PLK: { titulo: 'Llantas Rawson 18" (lote especial)', detalle: 'Amarok Highline V6 SE: lote Gris Volcan (600 u.) con llantas Rawson 18" en vez de las de serie. Mismo precio.', img: 'rawson18.jpg', circular: 'C98/25' },
  PLM: { titulo: 'Llantas Talca 20" (lote especial)', detalle: 'Amarok Extreme V6 SE: lote especial con llantas Talca 20". Mismo precio.', img: 'talca20.jpg', circular: 'C98/25' },
  PLR: { titulo: 'Llantas Posadas 17" (lote especial)', detalle: 'Amarok Comfortline TDI 4x2 SE: lote de 329 u. con llantas Posadas 17". Mismo precio.', img: 'posadas17.jpg', circular: 'C22/26' },
  PLS: { titulo: 'Llantas Manaus 18" (lote especial)', detalle: 'Amarok Highline TDI AT 4x2 SE: lote de 227 u. con llantas Manaus 18". Mismo precio.', img: 'manaus18.jpg', circular: 'C22/26' },
  PHH: { titulo: 'Llantas Talca oscurecidas 20" (lote especial)', detalle: 'Amarok Black Style V6 SE: lote de 113 u. con llantas Talca oscurecidas 20". Mismo precio.', img: 'talca20-oscurecida.jpg', circular: 'C22/26' }
};
function _equipamientoReparto(r) {
  var d = String(r.descripcion || '').toUpperCase().replace(/\s+/g, ' ').trim();
  var toks = String(r.modelo_codigo || '').toUpperCase().trim().split(/\s+/).slice(1);
  var out = [];
  var paq = null;
  for (var i = 0; i < toks.length; i++) if (EQUIP_PAQ[toks[i]]) { paq = toks[i]; break; }
  if (!paq && d.indexOf('AMAROK') >= 0 && /\bSE\b/.test(d)) {
    if (d.indexOf('BLACK STYLE') >= 0) paq = 'PHH';
    else if (d.indexOf('EXTREME') >= 0) paq = 'PLM';
    else if (d.indexOf('V6') >= 0 && d.indexOf('HIGHLINE') >= 0) paq = 'PLK';
    else if (d.indexOf('V6') >= 0 && d.indexOf('COMFORTLINE') >= 0) paq = 'PLJ';
    else if (d.indexOf('TDI') >= 0 && d.indexOf('HIGHLINE') >= 0) paq = 'PLS';
    else if (d.indexOf('TDI') >= 0 && d.indexOf('COMFORTLINE') >= 0) paq = 'PLR';
  }
  if (paq) { var p = EQUIP_PAQ[paq]; out.push({ codigo: paq, titulo: p.titulo, detalle: p.detalle + ' (' + p.circular + ')', img: EQUIP_IMG_BASE + p.img }); }
  // C146/26: Amarok Comfortline MY27, auxilio de aleacion desde estos chasis por variante.
  var serie = String(r.vin || '').toUpperCase().slice(-8);
  var m = /^VA(\d{6})$/.exec(serie);
  if (m && d.indexOf('AMAROK') >= 0 && d.indexOf('COMFORTLINE') >= 0) {
    var n = Number(m[1]), desde = null;
    if (d.indexOf('V6') >= 0) desde = /\bSE\b/.test(d) ? 4827 : 4573;
    else if (d.indexOf('TDI') >= 0) desde = /\bMT\b/.test(d) ? 4570 : 4490;
    if (desde !== null) {
      if (n >= desde) out.push({ codigo: 'AUX', titulo: 'Auxilio de ALEACION 17"', detalle: 'Comfortline MY27 desde chasis VA00' + desde + ': auxilio con llanta de aleacion en vez de chapa. Sin cambio de precio (C146/26).', img: EQUIP_IMG_BASE + 'auxilio-aleacion17.jpg' });
      else out.push({ codigo: 'AUX', titulo: 'Auxilio de CHAPA 17"', detalle: 'Chasis anterior al cambio de la C146/26 (desde VA00' + desde + '): auxilio de chapa, no prometer el de aleacion.', img: null });
    }
  }
  return out;
}

function getReparto() {
  var periodo = _repartoPeriodo();
  var rows = [];
  try {
    // comision_anio: el AÑO de comision NO es el model year. La Tiguan R-Line
    // TM086608 es comision 2025 y MY2026, igual que 10 de las 12 Taos de
    // diciembre-26. Solo lo trae el mail de VW, nunca la factura, y Fer lo mira
    // para decidir que compra: por eso va en la fila.
    rows = _repartoRead('/reparto_vw?select=vin,canal,zona,centrega,modelo_codigo,my,familia,descripcion,color_codigo,comision,comision_anio,status,estado_compra,comprado_at&periodo=eq.' + periodo) || [];
  } catch (e) {}

  var coloresDb = {};
  try { (_repartoRead('/reparto_colores?select=codigo,nombre') || []).forEach(function (c) { coloresDb[c.codigo] = c.nombre; }); } catch (e) {}
  var colores = Object.assign({}, REPARTO_COLORES_BASE, coloresDb);

  // Ventas + stock por modelo (cruce por NOMBRE con el motor) + desglose por color.
  var motorByNorm = {};
  var motor = null;
  try {
    motor = _cached('motor', CACHE_TTL_SEC, false, getBaratitoMotor);
    (motor.modelos || []).forEach(function (m) {
      var v = { ventasPorMes: m.ventasPorMes, stock: m.stock, colores: m.colores || [], chasis: m.chasis || [], nombreCorto: m.nombreCorto, diasVenta: m.diasVenta || null,
        // insumos para elegir el margen al comprar (ver _precioDeMargen)
        sim: m.sim || null, lista: m.lista || 0, precioOferta: m.precioOferta || 0, gananciaPct: m.gananciaPct || 0 };
      if (m.modelo) motorByNorm[_repartoNtrim(m.modelo)] = v;
      if (m.nombreCorto) motorByNorm[_repartoNtrim(m.nombreCorto)] = v;
    });
  } catch (e) {}

  // Stock VIRTUAL (compradas a VW aun no en Oversoft) para sumar al stock por
  // modelo/color y a la rotacion del Reparto. NO va a vendedores ni a Stock/Stock.
  var virt = { byNc: {}, colorByNc: {}, chasisByNc: {} };
  try { virt = _stockVirtualCompras(); } catch (e) {}

  // Cruce Oversoft para las compradas: presencia + modelo + color + chasis (para
  // que Fer chequee que coincida lo que cargo el sistema antes del OK). Se cruza
  // por SERIE (ultimos 8 del VIN) y no por VIN completo: asi tambien entran las
  // manuales cuyo chasis Valeria cargo como serie corta (8) — para un VIN normal
  // slice(-8) == la serie de Oversoft, asi que sirve para todas.
  var cruceSeries = rows.filter(function (r) { return r.estado_compra === 'comprado' || r.estado_compra === 'ok'; })
    .map(function (r) { return String(r.vin || '').toUpperCase().slice(-8); })
    .filter(function (s) { return s && s.indexOf('MAN-') < 0; });   // sin chasis aun -> no busca
  var cruce = {};
  if (cruceSeries.length) {
    var h = { headers: { apikey: OVERSOFT_KEY, Authorization: 'Bearer ' + OVERSOFT_KEY }, muteHttpExceptions: true };
    var ovGet = function (path) { var res = UrlFetchApp.fetch(OVERSOFT_URL + path, h); return res.getResponseCode() < 300 ? JSON.parse(res.getContentText()) : []; };
    var rawu = [];
    for (var i = 0; i < cruceSeries.length; i += 60) {
      var lote = cruceSeries.slice(i, i + 60).map(function (s) { return '"' + s + '"'; }).join(',');
      rawu = rawu.concat(ovGet('/unidades?select=serie,vin,modelo,color,fechaderecepcion,preventa&serie=in.(' + encodeURIComponent(lote) + ')'));
    }
    // mapas modelo (codigodecompra -> descripcion) y color (colorid -> descripcion).
    // descOvsBase: codigo SIN el sufijo de modelo-year -> descripcion. Es el fallback
    // para cuando la unidad trae un MY todavia NO catalogado (ej "AGDD8A MY2026",
    // "5URTT4 MY27") y asi mostrar el nombre del modelo en vez del codigo pelado.
    // PERO hay bases COMPARTIDAS por trims distintos (AGDD8A = Amarok Extreme / Hero
    // / Black Style, CH24K3 = Nivus Highline / Outfit, DF14D3 = Tera High / Outfit):
    // ahi elegir uno es adivinar, y adivinar mal es peor que no saber — el panel
    // mostraba "Oversoft: Hero" para un Extreme y marcaba ⚠ una unidad que en el
    // sistema estaba perfecta. Base ambiguo -> sin nombre: queda modeloResuelto=false
    // y manda la descripcion del Pedido (misma cadena que usa el motor).
    var descOvs = {}, descOvsBase = {}, baseAmbiguo = {}, off = 0;
    for (var k = 0; k < 12; k++) {
      var ch = ovGet('/modelos?select=codigodecompra,descripcionoperativa&order=modeloid&limit=1000&offset=' + off);
      for (var j = 0; j < ch.length; j++) if (ch[j].codigodecompra) {
        var cc = String(ch[j].codigodecompra).trim();
        var dsc = ch[j].descripcionoperativa;
        descOvs[cc] = dsc;
        var bc = _baseCod(cc);
        if (descOvsBase[bc] === undefined) descOvsBase[bc] = dsc;
        else if (_repartoNtrim(descOvsBase[bc]) !== _repartoNtrim(dsc)) baseAmbiguo[bc] = true;
      }
      if (ch.length < 1000) break; off += 1000;
    }
    var colOvs = {};
    ovGet('/colores?select=colorid,descripcion&limit=2000').forEach(function (c) { colOvs[c.colorid] = String(c.descripcion || '').trim(); });
    rawu.forEach(function (u) {
      var codU = String(u.modelo || '').trim();
      var bcU = _baseCod(codU);
      // '' = Oversoft no dice nada confiable de esta unidad (codigo sin catalogar y
      // base compartido por varios trims) -> no se inventa un nombre.
      var nombreOv = descOvs[codU] || (baseAmbiguo[bcU] ? '' : (descOvsBase[bcU] || ''));
      cruce[String(u.serie || '').toUpperCase().trim()] = {
        serie: String(u.serie || '').trim(),
        vin: String(u.vin || '').trim(),
        fechaRecepcion: u.fechaderecepcion ? String(u.fechaderecepcion).slice(0, 10) : null,
        preventa: u.preventa ? String(u.preventa) : null,
        codigo: codU,                          // codigo crudo Oversoft (para cruzar por codigo base)
        modelo: nombreOv || codU,              // nombre; si no resuelve queda el codigo (se reemplaza luego por el Pedido)
        modeloResuelto: !!nombreOv,            // false = trim/MY nuevo sin catalogar
        color: colOvs[u.color] || ''
      };
    });
  }

  // Margen/precio ya fijado por chasis (portal_precios_unidad), para mostrarlo en
  // el reparto y poder corregirlo antes de que la unidad entre a Oversoft.
  var margenPorSerie = {};
  try {
    var seriesTodas = rows.map(function (r) { return _serieDeVin(r.vin); }).filter(function (s) { return s && s.indexOf('MAN-') < 0; });
    for (var mi = 0; mi < seriesTodas.length; mi += 100) {
      (_repartoRead('/portal_precios_unidad?select=serie,precio,gcia_pct,activo,origen&serie=in.(' + _repartoInList(seriesTodas.slice(mi, mi + 100)) + ')') || [])
        .forEach(function (u) {
          margenPorSerie[String(u.serie || '').toUpperCase()] = {
            precio: Number(u.precio) || 0,
            gciaPct: u.gcia_pct === null || u.gcia_pct === undefined ? null : Number(u.gcia_pct),
            activo: u.activo !== false, origen: u.origen || null
          };
        });
    }
  } catch (e) {}

  // Saca tildes ANTES de limpiar (NFD + combining marks). Sin esto "Volcan" (como
  // lo carga Oversoft) y "Volcán" (como viene el reparto de VW) quedaban "volcan"
  // vs "volcn" → colorMatch false → ⚠ revisá eterno por una sola tilde. Mismo
  // criterio que _stockColNorm.
  var norm = function (s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, ''); };
  var incl = function (a, b) { a = norm(a); b = norm(b); return !!a && !!b && (a === b || a.indexOf(b) >= 0 || b.indexOf(a) >= 0); };

  rows.sort(function (a, b) { return (a.familia || '').localeCompare(b.familia || '') || (a.descripcion || '').localeCompare(b.descripcion || ''); });
  var now = Date.now();
  var items = rows.map(function (r) {
    var esManual = String(r.vin || '').toUpperCase().indexOf('MAN-') === 0;  // alta manual, sin chasis aun
    var ov = esManual ? null : (cruce[String(r.vin).toUpperCase().slice(-8)] || null);
    var dias = r.comprado_at ? Math.floor((now - new Date(r.comprado_at).getTime()) / 86400000) : null;
    var mm = motorByNorm[_repartoNtrim(r.descripcion)];
    var nc = mm ? mm.nombreCorto : null;
    var colorNom = colores[r.color_codigo] || r.color_codigo;
    // Compras cargadas SIN color (el listado de facturacion de VW no lo trae): el
    // color lo pone Oversoft cuando la unidad entra. No hay nada que comparar, asi
    // que no se marca ⚠ ni se traba el auto-OK por un dato que nunca se cargo.
    var sinColorCargado = !String(colorNom || '').trim();
    if (sinColorCargado && ov && ov.color) colorNom = String(ov.color).trim();
    var chRaw = mm ? (mm.chasis || []) : [];
    var chasisStock = chRaw.map(function (c) {
      var d = c.fechaRecepcion ? Math.floor((now - new Date(c.fechaRecepcion).getTime()) / 86400000) : null;
      return { serie: c.serie, color: c.color, fechaRecepcion: c.fechaRecepcion, dias: d, viejo: (d != null && d > 90), virtual: false };
    });
    // Sumar las compradas-aun-no-en-Oversoft (stock virtual) de este modelo.
    var vAdd = (nc && virt.byNc[nc]) || 0;
    ((nc && virt.chasisByNc[nc]) || []).forEach(function (c) {
      chasisStock.push({ serie: c.serie, color: c.color, fechaRecepcion: null, dias: c.dias, viejo: c.viejo, virtual: true });
    });
    chasisStock.sort(function (a, b) { return (b.dias == null ? -1 : b.dias) - (a.dias == null ? -1 : a.dias); });
    var coloresStock = mm ? (mm.colores || []).map(function (c) { return { color: c.color, stock: c.stock }; }) : [];
    var vcmap = (nc && virt.colorByNc[nc]) || {};
    Object.keys(vcmap).forEach(function (cn) {
      var found = null;
      for (var ci = 0; ci < coloresStock.length; ci++) if (_stockColNorm(coloresStock[ci].color) === _stockColNorm(cn)) { found = coloresStock[ci]; break; }
      if (found) found.stock += vcmap[cn]; else coloresStock.push({ color: cn, stock: vcmap[cn] });
    });
    coloresStock.sort(function (a, b) { return b.stock - a.stock || String(a.color).localeCompare(String(b.color)); });
    var hayStock = !!mm || vAdd > 0 || coloresStock.length > 0;
    // Nombre de Oversoft para mostrar/conciliar: si el codigo NO esta catalogado
    // (trim/MY nuevo, ej "CH21R4 MY27"), NUNCA mostramos el codigo pelado. El chasis
    // ya identifica la MISMA unidad fisica → el modelo es el del Pedido (mail de VW).
    var chasisMatch = ov ? (String(ov.serie || '').toUpperCase() === String(r.vin || '').toUpperCase().slice(-8)) : null;
    if (ov && ov.modeloResuelto === false) {
      if (chasisMatch && r.descripcion) ov.modelo = String(r.descripcion).trim();
      else if (r.familia) ov.modelo = String(r.familia).trim();
    }
    return Object.assign({}, r, {
      color_nombre: colorNom,
      // Clave de modelo NORMALIZADA (la misma que cruza contra el motor). VW escribe
      // el MISMO producto de dos formas en el reparto ("Amarok Comfortline V6 AT 4x4
      // G2" y "... 4x4 SE G2"), asi que agrupar por la descripcion cruda parte el
      // modelo en dos y se cuenta de menos (Fer compro 2 Comfort V6 y la columna
      // "Comp. mes" mostraba 1). Agrupar SIEMPRE por modeloKey, nunca por descripcion.
      modeloKey: _repartoNtrim(r.descripcion) || String(r.descripcion || '').trim(),
      ventasPorMes: mm ? mm.ventasPorMes : null,
      // rotacion REAL del modelo (dias promedio en venderse, ult. 12 meses) para
      // mostrarla por fila junto a stock/ventas. Misma fuente que la seccion Rotacion.
      diasVenta: (mm && mm.diasVenta) ? mm.diasVenta.diasProm : null,
      diasVentaN: (mm && mm.diasVenta) ? (mm.diasVenta.n || 0) : 0,
      diasLentoN: (mm && mm.diasVenta) ? (mm.diasVenta.lentoN || 0) : 0,
      diasLentoMax: (mm && mm.diasVenta) ? (mm.diasVenta.lentoMax || 0) : 0,
      stockActual: hayStock ? ((mm ? (Number(mm.stock) || 0) : 0) + vAdd) : null,
      coloresStock: hayStock ? coloresStock : null,
      chasisStock: chasisStock,
      tieneAntiguedad: chasisStock.some(function (c) { return c.viejo; }),
      equip: _equipamientoReparto(r),
      enOversoft: !!ov, oversoft: ov, diasComprado: dias, manual: esManual,
      // Precio del MODELO hoy + insumos para calcular el precio de un margen
      // objetivo en el front (elegir margen al comprar). `sim.otros` es fracción
      // de la lista, no pesos — ver _precioDeMargen.
      precioModelo: mm ? { lista: mm.lista, oferta: mm.precioOferta, gciaPct: mm.gananciaPct, sim: mm.sim } : null,
      // margen ya fijado para ESTE chasis (si ya se compró con margen elegido)
      margenUnidad: margenPorSerie[_serieDeVin(r.vin)] || null,
      // coincide si el codigo base de Oversoft == el modelo_codigo del reparto (lo
      // mas confiable, aguanta MY nuevos sin catalogar), o si los nombres matchean.
      modeloMatch: ov ? (
        (r.modelo_codigo && ov.codigo && _baseCod(ov.codigo) === _baseCod(r.modelo_codigo))
        || _repartoNtrim(ov.modelo) === _repartoNtrim(r.descripcion)
        || incl(ov.modelo, r.descripcion)
      ) : null,
      colorMatch: ov ? (sinColorCargado ? true : incl(ov.color, colorNom)) : null,
      colorDeOversoft: sinColorCargado && !!(ov && ov.color),
      chasisMatch: chasisMatch,
      // manual sin chasis: ni alerta ni "esperando" — falta que Valeria cargue el chasis
      alerta: r.estado_compra === 'comprado' && !esManual && !ov && dias !== null && dias >= 2
    });
  });

  // AUTO-OK: las compradas que coinciden en TODO con Oversoft (modelo + color +
  // chasis) se confirman SOLAS — sin que Fer toque OK. Las que tienen alguna
  // diferencia (⚠) quedan en "Comprado · a conciliar" para revisión manual. Se
  // corre cada vez que se abre el reparto (idempotente: si ya está ok, no entra).
  var autoVins = items.filter(function (it) {
    return it.estado_compra === 'comprado' && it.enOversoft &&
      it.modeloMatch === true && it.colorMatch === true && it.chasisMatch === true;
  }).map(function (it) { return it.vin; });
  if (autoVins.length) {
    try {
      UrlFetchApp.fetch(SUPA_URL + '/reparto_vw?vin=in.(' + _repartoInList(autoVins) + ')', {
        method: 'patch', headers: Object.assign(_repartoWHeaders(), { Prefer: 'return=minimal' }),
        payload: JSON.stringify({ estado_compra: 'ok' }), muteHttpExceptions: true });
      var serAuto = autoVins.map(function (v) { return _serieDeVin(v); });
      var hhA = { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY, 'Content-Type': 'application/json', Prefer: 'return=minimal' };
      UrlFetchApp.fetch(SUPA_URL + '/compras_vw?serie=in.(' + _repartoInList(serAuto) + ')', {
        method: 'patch', headers: hhA, payload: JSON.stringify({ conciliado: true }), muteHttpExceptions: true });
      try { _cacheDrop('comprasvw'); } catch (e) {}
      // reflejar en la respuesta: ya pasan a 'ok' (sección Confirmados)
      items.forEach(function (it) { if (autoVins.indexOf(it.vin) >= 0) it.estado_compra = 'ok'; });
    } catch (e) {}
  }

  // "Compr. mes" de la rotacion: lo comprado ESTE mes por las dos vias (reparto
  // + carga de Monica en Compras VW), dedup por serie. Se calcula aca porque `items`
  // ya esta resuelto (con el auto-OK aplicado) y el catalogo ya se leyo.
  var compradasMes = { porModelo: {}, porColor: {}, total: 0 };
  try { compradasMes = _repartoCompradasMes(items, periodo, _catalogoPorNorm()); } catch (e) {}
  return { periodo: periodo, items: items, colores: colores, rotacion: _repartoRotacion(motor, virt, compradasMes), autoConciliadas: autoVins.length,
    // Puntos que se le suman al margen del Baratito cuando se compra sin elegir
    // margen a mano (regla fija, editable en app_config.reparto_margen_extra).
    margenExtra: _repartoMargenExtra() };
}

// =======================================================================
// FACTURACIÓN — triángulo Reparto(pedido) ↔ Factura VW(facturado) ↔ Oversoft(cargado)
// Lee facturas_vw (PDF de unidades de VW parseados, los sube el script de la PC del
// sync: C:\proyectos\facturas-vw\cargar_facturas.py) y por cada factura del mes cruza
// con Oversoft (lo cargado), compras_vw (lo que cargó Valeria) y reparto_vw (lo
// pedido). Marca: SIN CARGAR (facturada, no en Oversoft), ERROR (descuadre de modelo/
// color o falta en Compras), u OK (en Oversoft + coincide + en Compras + en reparto).
// =======================================================================
function getFacturas(params) {
  var mes = String((params && params.mes) || '').trim();
  if (!/^[a-zñ]+-\d{2}$/.test(mes)) mes = _mesNombrePeriodo(_yyyyMm(new Date()));
  // facturas_vw tiene RLS → leer con service key (_repartoRead), no anon (_supaGet)
  var fact = _repartoRead('/facturas_vw?select=*&mes=eq.' + encodeURIComponent(mes) + '&order=fecha.desc') || [];
  var mesesSet = {};
  (_repartoRead('/facturas_vw?select=mes') || []).forEach(function (r) { if (r.mes) mesesSet[r.mes] = true; });

  var series = fact.map(function (f) { return String(f.serie || '').trim(); }).filter(Boolean);
  var h = { headers: { apikey: OVERSOFT_KEY, Authorization: 'Bearer ' + OVERSOFT_KEY }, muteHttpExceptions: true };
  var ovGet = function (path) { var r = UrlFetchApp.fetch(OVERSOFT_URL + path, h); return r.getResponseCode() < 300 ? JSON.parse(r.getContentText()) : []; };

  var uni = {};
  for (var i = 0; i < series.length; i += 60) {
    var lote = series.slice(i, i + 60).map(function (s) { return '"' + s + '"'; }).join(',');
    ovGet('/unidades?select=serie,modelo,color,fechaderecepcion,preventa&serie=in.(' + encodeURIComponent(lote) + ')').forEach(function (u) { uni[String(u.serie).trim()] = u; });
  }
  var descOvs = {}, descOvsBase = {}, off = 0;
  if (series.length) for (var k = 0; k < 12; k++) {
    var ch = ovGet('/modelos?select=codigodecompra,descripcionoperativa&order=modeloid&limit=1000&offset=' + off);
    for (var j = 0; j < ch.length; j++) if (ch[j].codigodecompra) {
      var cc = String(ch[j].codigodecompra).trim();
      descOvs[cc] = ch[j].descripcionoperativa; descOvsBase[_baseCod(cc)] = ch[j].descripcionoperativa;
    }
    if (ch.length < 1000) break; off += 1000;
  }
  var colOvs = {};
  if (series.length) ovGet('/colores?select=colorid,descripcion&limit=2000').forEach(function (c) { colOvs[c.colorid] = String(c.descripcion || '').trim(); });

  var compById = {};
  (_supaGet('/compras_vw?select=serie,modelo_valeria,color,conciliado') || []).forEach(function (c) { compById[String(c.serie || '').trim().toUpperCase()] = c; });
  var repById = {};
  (_repartoRead('/reparto_vw?select=vin,descripcion,modelo_codigo,color_codigo,estado_compra') || []).forEach(function (r) { repById[String(r.vin || '').toUpperCase().slice(-8)] = r; });

  var colNorm = function (s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, ''); };
  // Igualdad de código tolerante: Oversoft a veces agrega una variante (" B") al
  // código base que la factura no trae (ej factura "AGDD8A" vs Oversoft "AGDD8A B").
  // Como además el chasis YA identifica la misma unidad, basta que el más corto sea
  // prefijo del más largo (mín 4 chars) para considerarlo el mismo modelo.
  var _codEq = function (a, b) {
    a = String(a || '').replace(/\s+/g, ''); b = String(b || '').replace(/\s+/g, '');
    if (!a || !b) return false;
    if (a === b) return true;
    var sh = a.length <= b.length ? a : b, lo = a.length <= b.length ? b : a;
    return sh.length >= 4 && lo.indexOf(sh) === 0;
  };
  var nErr = 0, nSinCargar = 0, nOk = 0;

  var filas = fact.map(function (f) {
    var s = String(f.serie || '').trim().toUpperCase();
    var u = uni[s] || null;
    var enOversoft = !!u;
    var fBase = _baseCod(f.codigo_vw);
    var ovBase = u ? _baseCod(u.modelo) : '';
    var ovColor = u ? (colOvs[u.color] || '') : '';
    var c = compById[s] || null, r = repById[s] || null;
    // nombre del modelo (NUNCA el código): catálogo por código/base, si no compra/reparto
    var nombre = descOvs[String(f.codigo_vw || '').trim()] || descOvsBase[fBase] || '';
    if (!nombre) nombre = (c && c.modelo_valeria) || (r && r.descripcion ? 'VW ' + r.descripcion : '') || f.descripcion || f.codigo_vw || '';

    var modeloMatch = enOversoft ? _codEq(fBase, ovBase) : null;
    var fw = colNorm(String(f.color || '').split(' ')[0]);
    var colorMatch = enOversoft ? (colNorm(f.color) === colNorm(ovColor) || (!!fw && colNorm(ovColor).indexOf(fw) >= 0) || (!!colNorm(f.color) && colNorm(ovColor).indexOf(colNorm(f.color)) >= 0)) : null;

    var problemas = [];
    if (enOversoft && modeloMatch === false) problemas.push('Modelo: factura ' + (f.codigo_vw || '?') + ' vs Oversoft ' + (u.modelo || '?'));
    if (enOversoft && colorMatch === false) problemas.push('Color: factura "' + (f.color || '?') + '" vs Oversoft "' + ovColor + '"');
    if (enOversoft && !c) problemas.push('No esta en Compras VW (Valeria no la cargo)');

    var estado;
    if (!enOversoft) { estado = 'sin_cargar'; nSinCargar++; }
    else if (problemas.length) { estado = 'error'; nErr++; }
    else { estado = 'ok'; nOk++; }

    return {
      serie: s, fc: f.fc_numero, fecha: f.fecha, codigoVW: f.codigo_vw, my: f.my,
      modelo: nombre, colorFactura: f.color,
      enOversoft: enOversoft, modeloOversoft: u ? u.modelo : '', colorOversoft: ovColor,
      modeloMatch: modeloMatch, colorMatch: colorMatch,
      enCompra: !!c, compraConciliada: !!(c && c.conciliado),
      enReparto: !!r, estadoReparto: r ? r.estado_compra : '', sinReparto: !r,
      problemas: problemas, estado: estado,
    };
  });

  return {
    mes: mes, meses: Object.keys(mesesSet).sort(), filas: filas, total: filas.length,
    errores: nErr, sinCargar: nSinCargar, ok: nOk, updatedAt: new Date().toISOString(),
  };
}

// =======================================================================
// ROTACIÓN (para decidir la compra) — por modelo y, dentro del modelo, por
// color. Ventana = los 4 meses calendario COMPLETOS anteriores al actual (no
// se incluye el mes en curso, que es parcial y deformaría el promedio; MISMA
// ventana que Análisis de stock y el portal /precios). Para cada modelo/color:
// vta/mes promedio y "meses de stock" = stock / vta-mes (cuántos meses dura el
// stock actual al ritmo de venta) + ROTACIÓN REAL (días en venderse cuando
// estuvo en stock, del motor: m.diasVenta). Todo sale del motor (Oversoft, ya
// cacheado), no pega de nuevo.
// =======================================================================
// Ventana de la seccion Rotacion del Reparto: MES EN CURSO + los 3 anteriores.
// Se incluye el mes corriente a proposito (antes eran los 4 CERRADOS): la compra
// se decide mirando como viene el mes, no como venia hace 30 dias. Ojo: el mes en
// curso es PARCIAL, asi que el promedio de un mes recien arrancado tira para abajo
// (y "meses de stock" para arriba). Devuelve descendente; el front la da vuelta
// para el titulo.
function _rotMesesRef() {
  var out = [], now = new Date();
  for (var i = 0; i <= 3; i++) {
    var d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    out.push(d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2));
  }
  return out;   // p.ej. ['2026-08','2026-07','2026-06','2026-05']
}
function _repartoRotacion(motor, virt, compradas) {
  virt = virt || { byNc: {}, colorByNc: {} };
  var refMeses = _rotMesesRef();
  var nMes = refMeses.length;
  var sum = function (vpm) { var s = 0; for (var i = 0; i < refMeses.length; i++) s += Number((vpm || {})[refMeses[i]]) || 0; return s; };
  var out = [];
  // Mes EN CURSO (parcial). Desde ago-26 el mes corriente TAMBIEN entra en el
  // promedio (refMeses), pero la columna "Vend. mes" lo sigue mostrando aparte:
  // es el dato que se mira para saber como viene el mes.
  var mesAct = _yyyyMm(new Date());
  // Desglose de "Vend. mes" (qué PV, qué color, con qué ganancia), indexado por
  // la MISMA clave normalizada que usa el reparto para cruzar modelos
  // (_repartoNtrim del nombre_corto = `modeloKey` de cada item). Lo consumen las
  // dos tablas del panel: la de pendientes y la de rotación.
  var ventasMes = {};
  ((motor && motor.modelos) || []).forEach(function (m) {
    var v4 = sum(m.ventasPorMes);
    var vMesAct = Number((m.ventasPorMes || {})[mesAct]) || 0;
    var stock = Number(m.stock) || 0;
    var dv = m.diasVenta || null;
    // Antes se descartaban los modelos sin stock ni ventas; ahora se listan TODOS
    // los del armado de precios (baratito) aunque esten en cero, en orden de catalogo.
    stock += (virt.byNc[m.nombreCorto] || 0);   // stock VIRTUAL (compradas a VW aun no en Oversoft)
    var vtaCol = m.ventasColorPorMes || {};
    var vcmap = virt.colorByNc[m.nombreCorto] || {};
    // Un color puede llegar escrito de dos formas segun la fuente (Oversoft dice
    // "Gris Volcan", el reparto de VW "Gris Volcán") y antes salian como DOS filas
    // distintas: una con el stock real y otra con la comprada. Se agrupa todo por
    // color NORMALIZADO (_stockColNorm) y se muestra el primer nombre visto, con
    // esta prioridad: stock real -> ventas -> dias -> comprada.
    var byNorm = {}, ordenN = [];
    var slot = function (nombre) {
      var n = _stockColNorm(nombre);
      if (!byNorm[n]) { byNorm[n] = { color: nombre, stock: 0, vpm: [], dv: null }; ordenN.push(n); }
      return byNorm[n];
    };
    (m.colores || []).forEach(function (c) { slot(c.color).stock += Number(c.stock) || 0; });
    Object.keys(vtaCol).forEach(function (c) { slot(c).vpm.push(vtaCol[c]); });
    if (dv) Object.keys(dv.colores || {}).forEach(function (c) { var s = slot(c); if (!s.dv) s.dv = dv.colores[c]; });
    Object.keys(vcmap).forEach(function (cn) { slot(cn).stock += vcmap[cn]; });
    var colores = ordenN.map(function (n) {
      var s = byNorm[n];
      var cv4 = 0, cvAct = 0;
      s.vpm.forEach(function (v) { cv4 += sum(v); cvAct += Number((v || {})[mesAct]) || 0; });
      var cdv = s.dv;
      return { color: s.color, stock: s.stock, venta4m: cv4, ventaMes: cv4 / nMes,
               mesesStock: cv4 > 0 ? s.stock / (cv4 / nMes) : null,
               ventaMesActual: cvAct,
               diasVenta: cdv ? cdv.diasProm : null, diasVentaN: cdv ? cdv.n : 0,
               diasLentoN: (cdv && cdv.lentoN) || 0, diasLentoMax: (cdv && cdv.lentoMax) || 0 };
    }).sort(function (a, b) { return b.venta4m - a.venta4m || b.stock - a.stock; });
    out.push({
      modelo: m.modelo, nombreCorto: m.nombreCorto, familia: m.familia,
      stock: stock, venta4m: v4, ventaMes: v4 / nMes,
      ventaMesActual: vMesAct,
      mesesStock: v4 > 0 ? stock / (v4 / nMes) : null,
      diasVenta: dv ? dv.diasProm : null, diasVentaN: dv ? dv.n : 0,
      diasLentoN: (dv && dv.lentoN) || 0, diasLentoMax: (dv && dv.lentoMax) || 0,
      colores: colores
    });
    // El detalle NO se cuelga del item (duplicaría el payload): va una sola vez
    // en el mapa `ventasMes`, que las dos tablas leen por modeloKey.
    if ((m.ventasMesDet || []).length) {
      var kv = _repartoNtrim(m.nombreCorto || m.modelo) || (m.nombreCorto || m.modelo);
      ventasMes[kv] = (ventasMes[kv] || []).concat(m.ventasMesDet);
    }
  });
  // Orden = el del catalogo/baratito (motor.modelos ya viene Polo Track -> ... -> Amarok).
  // No se reordena por ventas, para que coincida con el panel de precios.
  return { meses: refMeses, mesActual: mesAct, items: out, ventasMes: ventasMes, compradas: compradas || null };
}

// =======================================================================
// INDUSTRIA — comparación patentamientos TGA vs total industria y total VW
// =======================================================================
// Cada mes guarda los totales del mercado para poder calcular share TGA.
// TGA patentadas viene del lado del frontend (cuenta carpetas patentadas del
// mes en la hoja `patentamientos`). Acá solo guardamos lo que el usuario
// carga: total industria y total VW.
//
// Hoja "industria" (autocreada). Columnas:
//   A mesKey ('YYYY-MM')   B industria_total (int)   C vw_total (int)   D tga_total (int)   E actualizado_at (ISO)
// Upsert por mesKey. Si setIndustria recibe solo uno de los campos, los otros
// se preservan (no se pisan a null).
//
// tga_total es opcional: cuando se carga manualmente, queda como "override"
// de la cuenta automática del front (que cuenta carpetas patentada=true de
// patentData). Sirve para meses cerrados sin carpetas vivas (ene/feb/mar).
//
// Migración: si la hoja existe con el header viejo (B/C/D = ind/vw/actualizado),
// _getIndustriaSheet detecta y corrige insertando tga_total como col D y
// moviendo actualizado_at a col E.

const INDUSTRIA_HEADERS = ['mesKey', 'industria_total', 'vw_total', 'tga_total', 'actualizado_at'];

// Google Sheets a veces auto-convierte "2026-01" a un Date (1 de enero de 2026)
// aún cuando se intenta forzar texto con apóstrofe inicial. Este helper
// normaliza: si la celda es Date, devuelve "YYYY-MM"; si es string, lo trimea.
function _industriaMesKeyDeCelda(v) {
  if (v instanceof Date) {
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    return y + '-' + m;
  }
  return String(v || '').trim();
}

function _getIndustriaSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName('industria');
  if (!sh) {
    sh = ss.insertSheet('industria');
    sh.getRange(1, 1, 1, INDUSTRIA_HEADERS.length).setValues([INDUSTRIA_HEADERS]);
    sh.setFrozenRows(1);
    sh.getRange('A:A').setNumberFormat('@');  // '2026-04' como texto
    return sh;
  }
  // Migración: si la hoja existía con el header viejo de 4 columnas, insertar
  // tga_total entre vw_total y actualizado_at. Idempotente.
  const headerRange = sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), 1));
  const header = headerRange.getValues()[0].map(v => String(v || '').trim());
  const dCol = header[3];
  if (dCol === 'actualizado_at' || dCol === '') {
    // Falta tga_total: insertar columna D vacía y reescribir headers
    sh.insertColumnAfter(3);
    sh.getRange(1, 1, 1, INDUSTRIA_HEADERS.length).setValues([INDUSTRIA_HEADERS]);
  } else if (dCol !== 'tga_total') {
    // Header inesperado, lo reescribimos por las dudas
    sh.getRange(1, 1, 1, INDUSTRIA_HEADERS.length).setValues([INDUSTRIA_HEADERS]);
  }
  return sh;
}

function getIndustria() {
  const sh = _getIndustriaSheet();
  const lastRow = sh.getLastRow();
  const datos = {};
  if (lastRow >= 2) {
    const data = sh.getRange(2, 1, lastRow - 1, INDUSTRIA_HEADERS.length).getValues();
    for (const r of data) {
      const mesKey = _industriaMesKeyDeCelda(r[0]);
      if (!/^\d{4}-\d{2}$/.test(mesKey)) continue;
      const ind = Number(r[1]);
      const vw  = Number(r[2]);
      const tga = Number(r[3]);
      datos[mesKey] = {
        industria_total: (isNaN(ind) || ind < 0) ? null : ind,
        vw_total:        (isNaN(vw)  || vw  < 0) ? null : vw,
        tga_total:       (isNaN(tga) || tga < 0) ? null : tga,
      };
    }
  }
  return { datos: datos, updatedAt: new Date().toISOString() };
}

function setIndustria(body) {
  const mesKey = String(body.mesKey || '').trim();
  if (!/^\d{4}-\d{2}$/.test(mesKey)) return { error: 'mesKey inválido: ' + mesKey };

  // Si el campo no viene en el body, lo dejamos como undefined → se preserva el valor previo
  const hasInd = Object.prototype.hasOwnProperty.call(body, 'industria_total');
  const hasVw  = Object.prototype.hasOwnProperty.call(body, 'vw_total');
  const hasTga = Object.prototype.hasOwnProperty.call(body, 'tga_total');
  let ind = hasInd ? body.industria_total : undefined;
  let vw  = hasVw  ? body.vw_total        : undefined;
  let tga = hasTga ? body.tga_total       : undefined;

  function _parseNum(v) {
    if (v === '' || v === null || v === undefined) return null;
    const n = Number(v);
    if (isNaN(n) || n < 0) return undefined; // inválido
    return n;
  }
  if (hasInd) { ind = _parseNum(ind); if (ind === undefined) return { error: 'industria_total inválido: ' + body.industria_total }; }
  if (hasVw)  { vw  = _parseNum(vw);  if (vw  === undefined) return { error: 'vw_total inválido: '        + body.vw_total }; }
  if (hasTga) { tga = _parseNum(tga); if (tga === undefined) return { error: 'tga_total inválido: '       + body.tga_total }; }

  const sh = _getIndustriaSheet();
  const lastRow = sh.getLastRow();
  const ahora = new Date().toISOString();

  // Aseguramos col A formato texto antes de cualquier escritura, así Sheets no
  // re-interpreta el mesKey "YYYY-MM" como Date (bug confirmado 2026-05-28).
  sh.getRange('A:A').setNumberFormat('@');

  if (lastRow >= 2) {
    const keys = sh.getRange(2, 1, lastRow - 1, 1).getValues();
    for (let i = 0; i < keys.length; i++) {
      if (_industriaMesKeyDeCelda(keys[i][0]) === mesKey) {
        const row = i + 2;
        const cur = sh.getRange(row, 1, 1, INDUSTRIA_HEADERS.length).getValues()[0];
        const curInd = (isNaN(Number(cur[1])) ? null : Number(cur[1]));
        const curVw  = (isNaN(Number(cur[2])) ? null : Number(cur[2]));
        const curTga = (isNaN(Number(cur[3])) ? null : Number(cur[3]));
        const newInd = hasInd ? ind : curInd;
        const newVw  = hasVw  ? vw  : curVw;
        const newTga = hasTga ? tga : curTga;
        // Re-escribimos el mesKey como texto puro (sin apóstrofe ni Date) para limpiar legacy.
        sh.getRange(row, 1, 1, INDUSTRIA_HEADERS.length).setValues([[mesKey, newInd, newVw, newTga, ahora]]);
        return { ok: true, mesKey: mesKey, industria_total: newInd, vw_total: newVw, tga_total: newTga, accion: 'update' };
      }
    }
  }
  sh.appendRow([mesKey, hasInd ? ind : null, hasVw ? vw : null, hasTga ? tga : null, ahora]);
  return { ok: true, mesKey: mesKey, industria_total: (hasInd ? ind : null), vw_total: (hasVw ? vw : null), tga_total: (hasTga ? tga : null), accion: 'insert' };
}

// =======================================================================
// BARATITO SNAPSHOTS — comparación venta vs oferta vigente del portal
// =======================================================================
// Cada venta tiene un snapshot del precio "baratito" al momento que aparece
// por primera vez. Permite que el indicador no cambie después aunque la
// oferta del portal varíe — refleja lo que el vendedor podía ofrecer en ese
// momento. Snapshot por # preventa (col C de la planilla "PVs").
//
// Hoja "ventas_baratito" (autocreada). Una fila por preventa:
//   A pv_key            (# preventa, texto)
//   B modelo
//   C baratito_fyf      (con flete y formulario)
//   D baratito_sin_fyf  (= baratito_fyf - FYF; 0 si sin_oferta)
//   E monto_fc          (factura cliente)
//   F acc               (accesorios)
//   G cliente_pago      (= monto_fc + acc)
//   H diff              (= cliente_pago - baratito_sin_fyf; 0 si sin_oferta)
//   I status            ('mejor' | 'baratito' | 'peor' | 'sin_oferta')
//   J snapshot_at       (ISO)

const VENTAS_BARATITO_HEADERS = [
  'pv_key', 'modelo', 'baratito_fyf', 'baratito_sin_fyf',
  'monto_fc', 'acc', 'cliente_pago', 'diff', 'status', 'snapshot_at',
];

function _getVentasBaratitoSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName('ventas_baratito');
  if (!sh) {
    sh = ss.insertSheet('ventas_baratito');
    sh.getRange(1, 1, 1, VENTAS_BARATITO_HEADERS.length).setValues([VENTAS_BARATITO_HEADERS]);
    sh.setFrozenRows(1);
    sh.getRange('A:A').setNumberFormat('@');  // pv_key como texto (puede tener ceros)
  }
  return sh;
}

function _readBaratitoSnapshots() {
  const sh = _getVentasBaratitoSheet();
  const lastRow = sh.getLastRow();
  const out = {};
  if (lastRow < 2) return out;
  const data = sh.getRange(2, 1, lastRow - 1, VENTAS_BARATITO_HEADERS.length).getValues();
  for (const r of data) {
    const pvKey = String(r[0] || '').trim();
    if (!pvKey) continue;
    out[pvKey] = {
      pvKey:          pvKey,
      modelo:         String(r[1] || ''),
      baratitoFyf:    Number(r[2]) || 0,
      baratitoSinFyf: Number(r[3]) || 0,
      montoFc:        Number(r[4]) || 0,
      acc:            Number(r[5]) || 0,
      clientePago:    Number(r[6]) || 0,
      diff:           Number(r[7]) || 0,
      status:         String(r[8] || ''),
      snapshotAt:     r[9] instanceof Date ? r[9].toISOString() : String(r[9] || ''),
    };
  }
  return out;
}

// Recibe un array de snapshots desde el frontend, los persiste:
//   - si no existe pv_key → append
//   - si existe con status 'sin_oferta' → update (puede haber mejorado el match)
//   - si existe con cualquier otro status → NO se pisa (snapshot inmutable)
function saveBaratitoSnapshots(snapshots) {
  if (!Array.isArray(snapshots) || !snapshots.length) {
    return { guardados: 0, actualizados: 0, duplicados: 0 };
  }
  const sh = _getVentasBaratitoSheet();
  const lastRow = sh.getLastRow();
  // Map pvKey → { fila (1-based), status }
  const existentes = {};
  if (lastRow >= 2) {
    const data = sh.getRange(2, 1, lastRow - 1, VENTAS_BARATITO_HEADERS.length).getValues();
    for (let i = 0; i < data.length; i++) {
      const k = String(data[i][0] || '').trim();
      if (k) existentes[k] = { fila: i + 2, status: String(data[i][8] || '').trim() };
    }
  }
  const ahora = new Date().toISOString();
  const filasNuevas = [];
  let actualizados = 0, duplicados = 0;
  for (const s of snapshots) {
    const pvKey = String(s.pvKey || '').trim();
    if (!pvKey) continue;
    const status = String(s.status || '').trim();
    if (!/^(mejor|baratito|peor|sin_oferta)$/.test(status)) continue;

    const fila = [
      "'" + pvKey,                       // texto, pv_key
      String(s.modelo || ''),
      Number(s.baratitoFyf) || 0,
      Number(s.baratitoSinFyf) || 0,
      Number(s.montoFc) || 0,
      Number(s.acc) || 0,
      Number(s.clientePago) || 0,
      Number(s.diff) || 0,
      status,
      ahora,
    ];

    const prev = existentes[pvKey];
    if (!prev) {
      existentes[pvKey] = { fila: lastRow + 1 + filasNuevas.length, status: status };
      filasNuevas.push(fila);
    } else if (prev.status === 'pre_feature') {
      // PV histórica del baseline → NO se snapshotea (la oferta de hoy no
      // refleja la del momento de la venta). Cuenta como duplicado.
      duplicados++;
    } else if (prev.status === 'sin_oferta' && status !== 'sin_oferta') {
      sh.getRange(prev.fila, 1, 1, VENTAS_BARATITO_HEADERS.length).setValues([fila]);
      actualizados++;
    } else {
      duplicados++;
    }
  }
  if (filasNuevas.length) {
    sh.getRange(sh.getLastRow() + 1, 1, filasNuevas.length, VENTAS_BARATITO_HEADERS.length)
      .setValues(filasNuevas);
  }
  // Invalidar cache de ventas así la próxima request trae los snapshots nuevos
  try { _cacheDrop('ventas'); } catch (e) {}
  return { guardados: filasNuevas.length, actualizados: actualizados, duplicados: duplicados };
}

// Lee de la hoja "ventas" todos los # preventa actuales (filtrados desde el
// VENTAS_MES_MINIMO). Sirve para armar el baseline "pre_feature".
function _readAllPvKeysFromVentas() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName('ventas') || ss.getSheets().find(s =>
    /^pvs?$/i.test(s.getName()) || /^ventas/i.test(s.getName())
  );
  if (!sh) return [];
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return [];

  // Col A=# venta · B=fecha PV · C=# preventa
  const range   = sh.getRange(1, 1, lastRow, 3);
  const display = range.getDisplayValues();
  const raw     = range.getValues();

  let headerRow = -1;
  for (let i = 0; i < Math.min(5, display.length); i++) {
    const a = String(display[i][0] || '').toLowerCase().trim();
    const b = String(display[i][1] || '').toLowerCase().trim();
    if (/(nro|n\b|venta|#)/.test(a) && /fecha/.test(b)) { headerRow = i; break; }
  }
  if (headerRow < 0) headerRow = 0;

  const out = [];
  for (let i = headerRow + 1; i < display.length; i++) {
    const fechaPv = _parseFecha(raw[i][1], display[i][1]);
    if (!fechaPv) continue;
    if (_yyyyMm(fechaPv) < VENTAS_MES_MINIMO) continue;
    const pvKey = String(display[i][2] || '').trim();
    if (pvKey) out.push(pvKey);
  }
  return out;
}

// Wipea TODOS los snapshots existentes y marca todas las PVs actuales como
// 'pre_feature' (baseline histórico, no se comparan). De acá en adelante,
// solo las PVs que aparezcan después de este punto van a generar snapshot
// real al cargarse la tab por primera vez.
//
// Acción destructiva: invalida los snapshots reales que existieran. Se llama
// una sola vez para limpiar la corrida retroactiva accidental, o cuando se
// quiere resetear el baseline a propósito.
function resetBaratitoBaseline() {
  const sh = _getVentasBaratitoSheet();
  const lastRow = sh.getLastRow();
  if (lastRow >= 2) {
    sh.getRange(2, 1, lastRow - 1, VENTAS_BARATITO_HEADERS.length).clearContent();
  }
  const pvKeys = _readAllPvKeysFromVentas();
  const ahora = new Date().toISOString();
  const filas = pvKeys.map(k => [
    "'" + k, '', 0, 0, 0, 0, 0, 0, 'pre_feature', ahora
  ]);
  if (filas.length) {
    sh.getRange(2, 1, filas.length, VENTAS_BARATITO_HEADERS.length).setValues(filas);
  }
  try { _cacheDrop('ventas'); } catch (e) {}
  return { ok: true, pre_feature: filas.length };
}

// Si la hoja ventas_baratito está vacía (sin filas de data), inicializa el
// baseline. Si ya hay filas (sea baseline o snapshots reales), no toca nada.
// Idempotente — el frontend lo llama una vez por primera carga, defensivo.
function initBaratitoBaselineIfEmpty() {
  const sh = _getVentasBaratitoSheet();
  if (sh.getLastRow() >= 2) {
    return { ok: true, accion: 'noop', motivo: 'baseline ya existe' };
  }
  return resetBaratitoBaseline();
}