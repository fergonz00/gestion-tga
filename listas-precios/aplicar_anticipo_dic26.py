# -*- coding: utf-8 -*-
"""Diciembre 2026 PROVISORIO: sobre la copia de noviembre (copiar_incentivos_provisorio.py)
aplica el "Incentivos Adicionales" que el Gerente Zonal anticipo por WhatsApp el 30-11-2026,
antes de la circular de condiciones de diciembre. Pedido de Fer: anticipar en el portal.

Cambios vs noviembre (montos Wholesale de la tabla del zonal, s/Imp y c/Imp):
 - Amarok Comfortline TDI MT 4x2: 1.381.357 -> 2.532.489 (c/Imp 2.798.400)
 - Amarok Comfortline TDI AT 4x2 y Highline TDI AT 4x2: 1.381.357 -> 3.683.620 (4.070.400)
 - NUEVOS: Amarok Highline V6 2.685.973 (2.968.000); Extreme/Hero/Black Style/Unlimited
   1.151.131 (1.272.000); Polo Robust y Polo Track + PNT 862.810 (1.044.000); T-Cross
   Comfortline/Highline/Highline Bi-tono 1.053.719 (1.275.000).
 - Polo Track: la tabla dice "MY27" y ya no lista el MY26 sin PNT. El catalogo no separa MY
   y no hay stock de Track pelado -> se deja la fila de noviembre (mismo monto). CONFIRMAR.
 - NO se carga el "Bonus especial dic-ene operaciones NO financiadas" (Polo 870.000, Tera y
   Nivus 850.000 c/Imp): depende de como pague cada cliente, no va al precio base.
 - Tactico, wholesale y performance: se asume IGUAL a noviembre (el zonal no los paso).
Al llegar la circular real: cargar_incentivos.py con mes 2026-12 la pisa entera.

Uso:  python aplicar_anticipo_dic26.py [--go]"""
import json, urllib.request, sys

MES = "2026-12"
CIRC = "anticipo zonal 30-11"
COND = "Adicional diciembre 2026 - Canal Tradicional - ANTICIPO del zonal (30-11), sin circular"
pat = [l.split("=", 1)[1].strip() for l in open(r"C:\proyectos\.secrets\supabase.env", encoding="utf8")
       if l.startswith("SUPABASE_PAT=") and l.split("=", 1)[1].strip()][-1]

def sql(q):
    req = urllib.request.Request(
        "https://api.supabase.com/v1/projects/wjfglsafgaltusmbnccl/database/query",
        data=json.dumps({"query": q}).encode(),
        headers={"Authorization": "Bearer " + pat, "Content-Type": "application/json",
                 "User-Agent": "Mozilla/5.0"})
    return json.load(urllib.request.urlopen(req))

# (codigo, nombre_corto, siva, civa)
CAMBIA = [
    ("AGDB33", "Amarok Comfortline TDI MT 4x2 SE G2", 2532489, 2798400),
    ("AGDB3X", "Amarok Comfortline TDI AT 4x2 SE G2", 3683620, 4070400),
    ("AGDC3X", "Amarok Highline TDI AT 4x2 SE G2", 3683620, 4070400),
]
NUEVO = [
    ("AGDC8A", "Amarok Highline V6 AT 4x4 G2", 2685973, 2968000),
    ("AGDD8A", "Amarok Extreme V6 AT 4x4 G2", 1151131, 1272000),
    ("AGDD8A", "Amarok Hero V6 AT 4x4 G2", 1151131, 1272000),
    ("AGDD8A", "Amarok Black Style V6 AT 4x4 SE G2", 1151131, 1272000),
    ("AGDD8A", "Amarok Unlimited V6 AT 4x4 G2", 1151131, 1272000),
    ("BZ3RT4", "Polo Robust MSI MT", 862810, 1044000),
    ("BZ31T4", "Polo Track MSI MT + PNT", 862810, 1044000),
    ("BF33K3", "T-Cross Comfortline 200TSI AT", 1053719, 1275000),
    ("BF34K3", "T-Cross Highline 200TSI AT", 1053719, 1275000),
    ("BF34K3", "T-Cross Highline Bi Tono 200TSI AT", 1053719, 1275000),
]
q = lambda s: s.replace("'", "''")

hay = sql("select nombre_corto from incentivos where mes='%s' and tipo='adicional1'" % MES)
hay = {r["nombre_corto"] for r in hay}
falta = [n for _, n, _, _ in CAMBIA if n not in hay]
dup = [n for _, n, _, _ in NUEVO if n in hay]
print("adicional1 en %s: %d filas · a cambiar: %d · nuevas: %d" % (MES, len(hay), len(CAMBIA), len(NUEVO)))
if falta or dup:
    print("FRENO: no estan para cambiar", falta, "/ ya existen", dup); sys.exit(1)
if "--go" not in sys.argv:
    print("(dry-run; --go para aplicar)"); sys.exit(0)

# el texto de las adicionales copiadas decia noviembre
sql("update incentivos set condicion = replace(condicion, 'noviembre 2026', 'diciembre 2026') "
    "where mes='%s' and tipo='adicional1'" % MES)
for c, n, s, v in CAMBIA:
    sql("update incentivos set monto_siva=%d, monto_civa=%d, circular='%s', condicion='%s' "
        "where mes='%s' and tipo='adicional1' and nombre_corto='%s'" % (s, v, CIRC, q(COND), MES, q(n)))
sql("insert into incentivos (mes,codigo,nombre_corto,tipo,monto_siva,monto_civa,condicion,circular) values "
    + ",".join("('%s','%s','%s','adicional1',%d,%d,'%s','%s')" % (MES, c, q(n), s, v, q(COND), CIRC)
               for c, n, s, v in NUEVO))

chk = sql("select nombre_corto, monto_civa from incentivos where mes='%s' and tipo='adicional1' "
          "and circular='%s' order by nombre_corto" % (MES, CIRC))
esp = {n: v for _, n, _, v in CAMBIA + NUEVO}
ok = len(chk) == len(esp) and all(esp.get(r["nombre_corto"]) == int(float(r["monto_civa"])) for r in chk)
for r in chk:
    print("  %-38s %s" % (r["nombre_corto"], format(int(float(r["monto_civa"])), ",")))
print("verificacion:", "OK %d/%d" % (len(chk), len(esp)) if ok else "REVISAR")
