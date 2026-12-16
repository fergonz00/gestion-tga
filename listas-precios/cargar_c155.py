# -*- coding: utf-8 -*-
"""Circular 155/26 (15-12-2026): tactico incremental Taos Highline / Highline Bi-Tono,
3.020.661 s/Imp - 3.655.000 c/Imp por unidad. Condicion:
  - unidades COMPRADAS hasta el 31/12/26 (incluye el stock previo a la circular)
  - PATENTADAS del 16/12/26 al 31/3/27, solo canal tradicional.
Como depende del chasis (fecha de compra), va POR CHASIS a `incentivos_unidad` (igual que la
C123), no a `incentivos` por modelo: gestion-next lo suma a la venta de ese chasis si patenta
dentro de la vigencia, y /precios lo muestra por unidad.
Candidatos: unidades CL24LZ de Oversoft (SOLO LECTURA) sin patentar o patentadas desde el 16/12,
con compra a VW (compras_vw.fecha_fc, o recepcion si no esta en compras_vw) hasta el 31/12/26.
Re-ejecutable: solo agrega chasis que falten. ⚠️ Correrlo de nuevo a principios de enero para
sumar los Taos Highline que VW facture hasta el 31/12.
Uso: python cargar_c155.py [--go]"""
import json, urllib.request, sys

CIRC, DESDE, HASTA, TOPE_COMPRA = "155/26", "2026-12-16", "2027-03-31", "2026-12-31"
SIVA, CIVA = 3020661, 3655000
pat = [l.split("=", 1)[1].strip() for l in open(r"C:\proyectos\.secrets\supabase.env", encoding="utf8")
       if l.startswith("SUPABASE_PAT=") and l.split("=", 1)[1].strip()][-1]
OVS_KEY = [l for l in open(r"C:\proyectos\ACCESO-GESTION.md", encoding="utf8") if "apikey:" in l][0].split("`")[1].split(": ", 1)[1]

def sql(q):
    req = urllib.request.Request(
        "https://api.supabase.com/v1/projects/wjfglsafgaltusmbnccl/database/query",
        data=json.dumps({"query": q}).encode(),
        headers={"Authorization": "Bearer " + pat, "Content-Type": "application/json", "User-Agent": "Mozilla/5.0"})
    return json.load(urllib.request.urlopen(req))

def ovs(path):  # replica Oversoft: SOLO GET
    req = urllib.request.Request("https://lezxwesdsqgracawcwcy.supabase.co/rest/v1/" + path,
                                 headers={"apikey": OVS_KEY, "Authorization": "Bearer " + OVS_KEY})
    return json.load(urllib.request.urlopen(req))

uds = ovs("unidades?select=modelo,serie,vin,preventa,fechapatentamiento,fechaderecepcion"
          "&modelo=like.CL24LZ*&or=(fechapatentamiento.is.null,fechapatentamiento.gte.%s)" % DESDE)
series = [u["serie"] for u in uds if u.get("serie")]
compra = {r["serie"]: str(r["fecha_fc"] or "")[:10] for r in sql(
    "select serie, fecha_fc from compras_vw where serie in (%s)" % ",".join("'%s'" % s for s in series))} if series else {}
ya = {r["serie"] for r in sql("select serie from incentivos_unidad where circular='%s'" % CIRC)}

nuevos = []
for u in uds:
    s = u["serie"]
    fc = compra.get(s) or str(u.get("fechaderecepcion") or "")[:10]
    bi = "BI" in (u.get("modelo") or "").upper()
    nc = "Taos Highline Bi Tono 250TSI AT" if bi else "Taos Highline 250TSI AT"
    ok = bool(fc) and fc <= TOPE_COMPRA
    print("  %-9s %-18s %-12s compra %-10s pat %-10s %s %s" % (s, u["modelo"], (u.get("preventa") or "").strip() or "libre",
          fc or "?", str(u.get("fechapatentamiento") or "")[:10] or "-", "YA" if s in ya else ("ENTRA" if ok else "NO"), nc))
    if ok and s not in ya:
        nuevos.append((u["vin"], s, nc))
print("a cargar: %d" % len(nuevos))
if not nuevos or "--go" not in sys.argv:
    print("(dry-run; --go para aplicar)" if nuevos else "nada nuevo"); sys.exit(0)

cond = ("Tactico incremental Taos Highline - unidad comprada hasta 31/12/26, patentamientos 16/12/26 al 31/3/27 "
        "- solo canal tradicional (C155)")
sql("insert into incentivos_unidad (vin,serie,nombre_corto,tipo,monto_siva,monto_civa,circular,vigencia_desde,vigencia_hasta,"
    "condicion,origen,confirmado) values " + ",".join(
        "('%s','%s','%s','tactico_incremental',%d,%d,'%s','%s','%s','%s','Circular 155/26 + stock Oversoft',true)"
        % (v, s, nc, SIVA, CIVA, CIRC, DESDE, HASTA, cond) for v, s, nc in nuevos))
chk = sql("select serie, monto_civa::bigint c, confirmado from incentivos_unidad where circular='%s' order by serie" % CIRC)
print("cargadas C155:", chk)
