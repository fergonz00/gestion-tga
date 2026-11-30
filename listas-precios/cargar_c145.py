# -*- coding: utf-8 -*-
"""Circular 145/26 - Condiciones Comerciales diciembre 2026 / enero 2027 (30-11-2026).

Diciembre ya estaba PROVISORIO (copia de la C129 + anticipo del zonal, ver aplicar_anticipo_dic26.py)
y la 145 lo confirmo al peso. Este script:
 1. DIC: pasa las filas provisorias a circular '145/26' (la C143 Virtus Exclusive queda '143/26',
    la 145 la exceptua), corrige 2 c/IMP de Nivus por 1 peso (Highline 6.055.121, Outfit 6.176.918)
    y AGREGA el wholesale del Polo Track + PNT (la 145 dice "Polo Track MSI MT (con / sin PNT)";
    la C129 solo nombraba el Track sin PNT).
 2. ENE-27: copia diciembre (misma circular, mismos montos) salvo:
    - Virtus Exclusive (C143 solo patentamientos dic-26) -> no va.
    - Tactico "Polo Track MSI MT": el sin PNT MY26 vence el 31/12; en enero el Track pelado es MY27
      -> 3.900.672 / 4.719.813 (fila "Polo Track MSI MT (MY27)" de la circular).
 NO se carga el bonus de operaciones NO financiadas (por chasis, depende de como pague el cliente).
Uso: python cargar_c145.py [--go]"""
import json, urllib.request, sys

CIRC = "145/26"
pat = [l.split("=", 1)[1].strip() for l in open(r"C:\proyectos\.secrets\supabase.env", encoding="utf8")
       if l.startswith("SUPABASE_PAT=") and l.split("=", 1)[1].strip()][-1]

def sql(q):
    req = urllib.request.Request(
        "https://api.supabase.com/v1/projects/wjfglsafgaltusmbnccl/database/query",
        data=json.dumps({"query": q}).encode(),
        headers={"Authorization": "Bearer " + pat, "Content-Type": "application/json",
                 "User-Agent": "Mozilla/5.0"})
    return json.load(urllib.request.urlopen(req))

dic = sql("select count(*) n, count(*) filter (where circular in ('129/26 (prov.)','anticipo zonal 30-11')) p "
          "from incentivos where mes='2026-12'")[0]
ene = sql("select count(*) n from incentivos where mes='2027-01'")[0]
pnt = sql("select count(*) n from incentivos where mes='2026-12' and tipo='whosale' and nombre_corto='Polo Track MSI MT + PNT'")[0]
print("dic: %s filas, %s provisorias · ene-27 ya cargadas: %s · whosale Track+PNT: %s" % (dic["n"], dic["p"], ene["n"], pnt["n"]))
if int(dic["n"]) != 105 or int(dic["p"]) != 104 or int(pnt["n"]) != 0:
    print("FRENO: diciembre no esta como lo deje el 30-11 (105 filas / 104 provisorias). Revisar."); sys.exit(1)
if "--go" not in sys.argv:
    print("(dry-run; --go para aplicar)"); sys.exit(0)

# 1. diciembre definitivo
sql("update incentivos set circular='%s', condicion=replace(replace(condicion,"
    "'Adicional diciembre 2026 - Canal Tradicional - ANTICIPO del zonal (30-11), sin circular',"
    "'Patentamientos diciembre 2026 - Canal Tradicional'),' (prov.)','') "
    "where mes='2026-12' and circular in ('129/26 (prov.)','anticipo zonal 30-11')" % CIRC)
sql("update incentivos set circular='143/26' where mes='2026-12' and circular='143/26 (prov.)'")
sql("update incentivos set monto_civa=6055121 where mes='2026-12' and tipo='tactico' and nombre_corto='Nivus Highline 200TSI AT'")
sql("update incentivos set monto_civa=6176918 where mes='2026-12' and tipo='tactico' and nombre_corto='Nivus Outfit 200TSI AT'")
sql("insert into incentivos (mes,codigo,nombre_corto,tipo,monto_siva,monto_civa,condicion,circular) values "
    "('2026-12','BZ31T4','Polo Track MSI MT + PNT','whosale',1173055,1419396,'compra whosale (con / sin PNT)','%s')" % CIRC)

# 2. enero 2027
sql("insert into incentivos (mes,codigo,nombre_corto,tipo,monto_siva,monto_civa,condicion,circular) "
    "select '2027-01',codigo,nombre_corto,tipo,monto_siva,monto_civa,"
    "replace(condicion,'diciembre 2026','enero 2027'),circular from incentivos "
    "where mes='2026-12' and circular='%s' order by id" % CIRC)
sql("update incentivos set monto_siva=3900672, monto_civa=4719813, "
    "condicion='50% objetivo - Polo Track MY27 (el sin PNT MY26 vencio el 31/12/26)' "
    "where mes='2027-01' and tipo='tactico' and nombre_corto='Polo Track MSI MT'")

# verificacion
for mes in ("2026-12", "2027-01"):
    r = sql("select count(*) n, sum(monto_civa)::bigint s, count(*) filter (where circular like '%%prov%%' or circular like 'anticipo%%') p "
            "from incentivos where mes='%s'" % mes)[0]
    print(mes, r)
chk = sql("select mes,tipo,nombre_corto,monto_civa::bigint c,circular from incentivos where "
          "nombre_corto in ('Polo Track MSI MT','Polo Track MSI MT + PNT','Virtus Exclusive 250TSI AT') "
          "and mes in ('2026-12','2027-01') and tipo in ('tactico','whosale','adicional1') order by mes,nombre_corto,tipo")
for r in chk:
    print("  %s %-10s %-28s %12s %s" % (r["mes"], r["tipo"], r["nombre_corto"], format(r["c"], ","), r["circular"]))
