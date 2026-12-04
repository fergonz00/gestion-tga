# -*- coding: utf-8 -*-
"""Circular 149/26 (04-12-2026): wholesale ADICIONAL exclusivo diciembre 2026, por unidad
FACTURADA por VW en diciembre (nota de credito), todos los modelos salvo Vento/Tiguan.

El motor (Apps Script _btDesdeSupabase / incPorMes) guarda UNA fila por (modelo, tipo): una
segunda fila 'whosale' PISA a la primera. Por eso se SUMA a la fila whosale de la C145 cuando
existe (circular '145/26 + 149/26') y se inserta una nueva cuando el modelo no tenia.
Montos = columna Wholesale de la fila MY26 (o 26/27). Polo Track sin PNT = fila MY26 sin PNT;
"+ PNT" = fila MY26 + PNT. Tera Pack Safe con su fila propia. Solo mes 2026-12 (enero no).
Uso: python cargar_c149.py [--go]"""
import json, urllib.request, sys

MES = "2026-12"
pat = [l.split("=", 1)[1].strip() for l in open(r"C:\proyectos\.secrets\supabase.env", encoding="utf8")
       if l.startswith("SUPABASE_PAT=") and l.split("=", 1)[1].strip()][-1]

def sql(q):
    req = urllib.request.Request(
        "https://api.supabase.com/v1/projects/wjfglsafgaltusmbnccl/database/query",
        data=json.dumps({"query": q}).encode(),
        headers={"Authorization": "Bearer " + pat, "Content-Type": "application/json",
                 "User-Agent": "Mozilla/5.0"})
    return json.load(urllib.request.urlopen(req))

# nombre_corto: (codigo, s/Imp, c/Imp)
W = {
 "Polo Robust MSI MT": ("BZ3RT4", 109195, 132125),
 "Polo Track MSI MT": ("BZ31T4", 269592, 326207),
 "Polo Track MSI MT + PNT": ("BZ31T4", 243403, 294518),
 "Polo COMFORTLINE 170TSI AT": ("BZ32D3", 277190, 335400),
 "Polo HIGHLINE 170TSI AT": ("BZ33D3", 260919, 315712),
 "Virtus Sense MSI MT": ("BZ4ET4", 124240, 150330),
 "Virtus Trendline 170TSI AT": ("BZ42D3", 137846, 166794),
 "Virtus Highline 170TSI AT": ("BZ44D3", 156389, 189230),
 "Virtus Exclusive 250TSI AT": ("BZ47NY", 179640, 217364),
 "Tera Trend MSI MT": ("DF11T4", 184589, 223353),
 "Tera Comfort 170TSI AT": ("DF13D3", 193139, 233698),
 "Tera High 170TSI AT": ("DF14D3", 196449, 237703),
 "Tera Outfit 170TSI AT": ("DF14D3", 200650, 242787),
 "Tera Trend MSI MT + Pack Safe I": ("DF11T4", 186844, 226081),
 "Tera Comfort 170TSI AT + Pack Safe II": ("DF13D3", 196873, 238217),
 "Nivus Sense 170TSI MT": ("CH21R4", 122846, 148644),
 "Nivus Trendline 200TSI AT": ("CH22K3", 297940, 360507),
 "Nivus Comfortline 200TSI AT": ("CH23K3", 272750, 330027),
 "Nivus Highline 200TSI AT": ("CH24K3", 289463, 350250),
 "Nivus Outfit 200TSI AT": ("CH24K3", 295827, 357951),
 "T-Cross Sense 170TSI MT": ("BF3PD4", 139950, 169339),
 "T-Cross Trendline 200TSI AT": ("BF32K3", 363457, 439782),
 "T-Cross Comfortline 200TSI AT": ("BF33K3", 403286, 487976),
 "T-Cross Highline 200TSI AT": ("BF34K3", 446943, 540801),
 "T-Cross Highline Bi Tono 200TSI AT": ("BF34K3", 450191, 544731),
 "T-Cross Extreme 200TSI AT": ("BF3XK3", 454450, 549884),
 "Taos Comfortline 250TSI AT": ("CL23LZ", 482521, 583850),
 "Taos Highline 250TSI AT": ("CL24LZ", 557076, 674062),
 "Taos Highline Bi Tono 250TSI AT": ("CL24LZ", 563343, 681646),
 "Saveiro Trendline CS MSI MT": ("5URTT4", 127425, 140805),
 "Saveiro Comfortline CD MSI MT": ("5UKWT4", 140422, 155166),
 "Saveiro Extreme CD MSI MT": ("5UK8T4", 155733, 172085),
 "Amarok Trendline TDI MT 4x2 G2": ("AGDA43", 228051, 251996),
 "Amarok Trendline TDI MT 4x4 G2": ("AGDA34", 268012, 296153),
 "Amarok Comfortline TDI MT 4x2 SE G2": ("AGDB33", 253889, 280547),
 "Amarok Comfortline TDI AT 4x2 SE G2": ("AGDB3X", 293121, 323899),
 "Amarok Highline TDI AT 4x2 SE G2": ("AGDC3X", 328031, 362474),
 "Amarok Comfortline V6 AT 4x4 G2": ("AGDB8A", 375153, 414545),
 "Amarok Highline V6 AT 4x4 G2": ("AGDC8A", 434881, 480543),
 "Amarok Extreme V6 AT 4x4 G2": ("AGDD8A", 461456, 509909),
 "Amarok Hero V6 AT 4x4 G2": ("AGDD8A", 461456, 509909),
 "Amarok Black Style V6 AT 4x4 SE G2": ("AGDD8A", 453982, 501650),
 "Amarok Unlimited V6 AT 4x4 G2": ("AGDD8A", 467269, 516332),
}
q = lambda s: s.replace("'", "''")

cat = {r["nombre_corto"] for r in sql("select nombre_corto from catalogo_modelos where activo=true")}
falta = [n for n in W if n not in cat]
ya = sql("select count(*) n from incentivos where mes='%s' and circular like '%%149/26%%'" % MES)[0]["n"]
ex = {r["nombre_corto"]: r for r in sql("select id, nombre_corto, monto_siva::bigint s, monto_civa::bigint c from incentivos "
                                         "where mes='%s' and tipo='whosale'" % MES)}
print("modelos C149: %d · ya tienen whosale C145: %d · nuevos: %d · fuera de catalogo: %s · ya cargada: %s"
      % (len(W), sum(n in ex for n in W), sum(n not in ex for n in W), falta, ya))
if falta or int(ya):
    print("FRENO"); sys.exit(1)
if "--go" not in sys.argv:
    print("(dry-run; --go para aplicar)"); sys.exit(0)

esperado = {}
for n, (cod, s, c) in W.items():
    if n in ex:
        e = ex[n]
        sql("update incentivos set monto_siva=%d, monto_civa=%d, circular='145/26 + 149/26', "
            "condicion='compra whosale (C145 %s + C149 adicional dic %s c/IVA, solo facturadas en dic-26)' where id=%s"
            % (int(e["s"]) + s, int(e["c"]) + c, format(int(e["c"]), ","), format(c, ","), e["id"]))
        esperado[n] = int(e["c"]) + c
    else:
        esperado[n] = c
nuevos = [(n, v) for n, v in W.items() if n not in ex]
sql("insert into incentivos (mes,codigo,nombre_corto,tipo,monto_siva,monto_civa,condicion,circular) values "
    + ",".join("('%s','%s','%s','whosale',%d,%d,'compra whosale adicional dic (solo facturadas en dic-26)','149/26')"
               % (MES, cod, q(n), s, c) for n, (cod, s, c) in nuevos))

chk = {r["nombre_corto"]: int(r["c"]) for r in sql("select nombre_corto, monto_civa::bigint c from incentivos "
                                                    "where mes='%s' and tipo='whosale'" % MES)}
dup = sql("select nombre_corto, count(*) n from incentivos where mes='%s' and tipo='whosale' group by 1 having count(*)>1" % MES)
bad = [n for n, v in esperado.items() if chk.get(n) != v]
print("verificacion: %d/%d OK · duplicados: %d · mal: %s" % (len(esperado) - len(bad), len(esperado), len(dup), bad))
