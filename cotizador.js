"use strict";
(function () {
/* ===== CONFIGURACIÓN: editá estos valores ===== */
const CONFIG = {
  whatsapp: "",            // número con código de país sin + (ej. 5491123456789). Vacío: WhatsApp pide elegir contacto
  mpVisita: "",            // link de pago de Mercado Pago para la visita. Vacío: se oculta el botón
  webhookFoto: "",         // URL de n8n que analiza la foto fuera de Claude (devuelve el mismo JSON)
  visita: 25000,           // precio de la visita, se descuenta del trabajo
  reserva: 0.15,           // seña sobre la mano de obra confirmada
  minimo: 120000,          // trabajo mínimo de mano de obra (estimado)
  redondeo: 5000,
  manos: 2,
  // Margen del rango según qué tan seguras son las medidas
  margen: { m2: 0.10, detalle: 0.12, foto: 0.25 },
  // Mano de obra $/m² AMBA (punto medio de referencias 2026). Reemplazalos por lo que cobran tus pintores.
  tarifa: { paredes: 6750, cielo: 8750, frente: 8250, rejas: 8000 },
  // Preparación $/m²: fisuras y enduido sobre toda la superficie; revoque y humedad sobre los m² afectados
  arreglo: { fisuras: 1750, enduido: 6000, revoque: 20000, humedad: 15500 },
  pisos: { 1: 1, 2: 1.2 },            // recargo por altura en frentes con escalera o andamio (estimado)
  // Silleta (3 pisos o más). Calibrado con un trabajo real en AMBA, nov 2026: ~48 m² de lateral,
  // hidrolavado, 3 manos de poliuretánica y revoque chico = $1.700.000 de mano de obra en 3 días.
  silleta: { m2: 34000, minimo: 850000, manos: 3, rend: 6 },
  // rend = m² por litro (o por unidad) y por mano
  pintura: {
    paredes: { rend: 10, economica: {n:"Alba Constructor Interior 20 L", u:20, p:104899}, media: {n:"Sherwin Williams Loxon Pro Mate 20 L", u:20, p:169000}, premium: {n:"Alba Albalatex Ultralavable 20 L", u:20, p:199900} },
    cielo:   { rend: 8,  economica: {n:"Casablanca Cielo Raso Antihongo 20 L", u:20, p:91960}, media: {n:"Alba Cielorraso Antihongo Permanente 20 L", u:20, p:124900}, premium: {n:"Sherwin Williams Loxon Cielorraso 20 L", u:20, p:210490} },
    frente:  { rend: 8,  economica: {n:"Polacrin Membrana Líquida Frentes 20 L", u:20, p:128687}, media: {n:"Recuplast Frentes Impermeabilizante 20 L", u:20, p:208200}, premium: {n:"Venier Supercapa Frentes 20 L", u:20, p:217459} },
    rejas:   { rend: 10, economica: {n:"Esmalte 3 en 1 Castel Baronia 4 L", u:4, p:48291}, media: {n:"Esmalte 3 en 1 Tersuave 4 L", u:4, p:56999}, premium: {n:"Esmalte 3 en 1 Petrilac 4 L", u:4, p:64750} }
  },
  aux: {
    fijador: {n:"Sellador fijador al agua Andina 4 L", u:4, p:21346, rend:40, para:"Fijar antes de pintar"},
    masilla: {n:"Recuplast masilla sella grietas 1 kg", u:1, p:14070, rend:30, para:"Tapar fisuras y agujeros"},
    enduido: {n:"Enduido interior Colorín Comodín 20 L", u:20, p:64456, para:"Emparejar la pared"},
    revoque: {n:"Weber Mix I revoque 2 en 1 30 kg", u:1, p:13224, para:"Reparar revoque"},
    humedad: {n:"Recublock antihumedad Sinteplast 4 L", u:4, p:94800, rend:6, para:"Bloquear la humedad"},
    kit:     {n:"Kit pintor: rodillos, pincel, bandeja, cinta y lija", u:1, p:30968, para:"Herramientas"}
  },
  afiliados: {}   // links de afiliado de ML por nombre de producto. Si falta, va a la búsqueda de ML
};

const INIT = () => ({
  trabajo:"interior", modo:"detalle", gama:"economica", cielo:true,
  prob:{fisuras:false, enduido:false, revoque:false, humedad:false}, revM2:"", humM2:"",
  rooms:[], frente:{ancho:"",alto:"",ab:"",pisos:1}, m2:"", rejasM2:"", ai:null, conMat:null
});
const fmt = n => "$" + Math.round(n).toLocaleString("es-AR");
const rnd = n => Math.round(n / CONFIG.redondeo) * CONFIG.redondeo;
const num = v => {
  if (typeof v !== "string" && typeof v !== "number") return 0;
  const n = parseFloat(String(v).replace(",", "."));
  return Number.isFinite(n) ? Math.max(0, n) : 0;
};
const m2txt = n => n.toFixed(n < 10 ? 1 : 0).replace(".", ",") + " m²";

/* superficies: cada una [min, max] en m² */
function areas(S){
  const out = {paredes:[0,0], cielo:[0,0], frente:[0,0], rejas:[0,0]};
  const both = (k, v) => out[k] = [v, v];
  if (S.modo === "foto"){
    if (!S.ai) return out;
    const list = Array.isArray(S.ai.trabajos) && S.ai.trabajos.length ? S.ai.trabajos
      : (num(S.ai.m2_max) ? [{tipo:S.ai.trabajo || S.trabajo, m2_min:S.ai.m2_min, m2_max:S.ai.m2_max}] : []);
    list.forEach(t => {
      const k = t?.tipo === "interior" ? "paredes" : t?.tipo;
      const max = num(t?.m2_max);
      if (typeof k !== "string" || !Object.hasOwn(out, k) || !max) return;
      const min = t.m2_min == null || t.m2_min === "" ? max : num(t.m2_min);
      out[k] = [out[k][0] + Math.min(min, max), out[k][1] + Math.max(min, max)];
    });
    if (out.paredes[1] && S.cielo && num(S.ai.cielo_m2)) both("cielo", num(S.ai.cielo_m2));
    return out;
  }
  if (S.trabajo === "interior"){
    if (S.modo === "m2"){ both("paredes", num(S.m2)); return out; }
    let w = 0, c = 0;
    S.rooms.forEach(r => { w += Math.max(0, 2*(num(r.l)+num(r.a))*num(r.h) - num(r.p)*1.8 - num(r.v)*1.5); c += num(r.l)*num(r.a); });
    both("paredes", w); if (S.cielo) both("cielo", c);
  } else if (S.trabajo === "frente"){
    both("frente", S.modo === "m2" ? num(S.m2) : Math.max(0, num(S.frente.ancho)*num(S.frente.alto) - num(S.frente.ab)*1.8));
  } else {
    both("rejas", num(S.modo === "m2" ? S.m2 : S.rejasM2));
  }
  return out;
}
const mid = a => (a[0] + a[1]) / 2;

function quote(S){
  const A = areas(S), T = CONFIG.tarifa, R = CONFIG.arreglo, items = [], flags = [];
  const base = mid(A.paredes) + mid(A.cielo) + mid(A.frente);       // superficie que se prepara
  const muro = mid(A.paredes) + mid(A.frente);                       // paredes donde puede haber revoque o humedad
  const sill = mid(A.frente) > 0 && S.frente.pisos === 3;
  const alto = mid(A.frente) > 0 && !sill ? (CONFIG.pisos[S.frente.pisos] || 1) : 1;
  const add = (label, qty, unit, price) => { if (qty > 0) items.push({label, qty, unit, price, sub: qty * price}); };
  add("Pintura de paredes", mid(A.paredes), "m²", T.paredes);
  add("Pintura de cielorrasos", mid(A.cielo), "m²", T.cielo);
  if (sill) add("Pintura con silleta (hidrolavado + 3 manos)", mid(A.frente), "m²", CONFIG.silleta.m2);
  else add("Pintura de frente", mid(A.frente), "m²", T.frente * alto);
  add("Rejas y aberturas", mid(A.rejas), "m²", T.rejas);
  const revM2 = S.prob.revoque ? (num(S.revM2) || Math.round(muro * 0.1 * 10) / 10) : 0;
  const humM2 = S.prob.humedad ? (num(S.humM2) || Math.round(muro * 0.1 * 10) / 10) : 0;
  if (base > 0){
    if (S.prob.fisuras) add("Masillado de fisuras", base, "m²", R.fisuras);
    if (S.prob.enduido) add("Enduido completo y lijado", mid(A.paredes) + mid(A.frente), "m²", R.enduido);
    if (S.prob.revoque) add("Reparación de revoque", revM2, "m²", R.revoque);
    if (S.prob.humedad) add("Tratamiento de humedad", humM2, "m²", R.humedad);
  }
  const k = CONFIG.margen[S.modo] || .12;
  const sum = items.reduce((s, i) => s + i.sub, 0);
  let lo = rnd(sum * (1 - k)), hi = rnd(sum * (1 + k));
  const total = A.paredes[1] + A.cielo[1] + A.frente[1] + A.rejas[1];
  const minimo = sill ? CONFIG.silleta.minimo : CONFIG.minimo;
  if (total && lo < minimo){ lo = minimo; hi = Math.max(hi, minimo); flags.push(`Aplica el trabajo mínimo ${sill ? "con silleta " : ""}de ${fmt(minimo)}.`); }
  if (sill) flags.push("Trabajo con silleteros: incluye hidrolavado de toda la superficie y 3 manos de pintura poliuretánica. Lo hacen silleteros con equipo y seguro para trabajo en altura.");
  else if (mid(A.frente) > 0 && S.frente.pisos === 2) flags.push("Incluye recargo por altura; el andamio se coordina en la visita.");
  if (S.prob.humedad) flags.push("Si la humedad viene de una pérdida o de los cimientos, primero hay que resolver la causa.");
  if (S.modo === "foto") flags.push("Superficie estimada desde la foto: el rango se achica cuando el pintor mide.");
  return {A, items, sum, lo, hi, k, flags, total, revM2, humM2};
}

function calcularMateriales(S, q, gama = S.gama){
  const X = CONFIG.aux, out = [];
  const IMG = {paredes:"balde", cielo:"balde", frente:"frentes", rejas:"esmalte"};
  const put = (pr, para, cant, img) => { if (cant > 0) out.push({pr, para, img: "m/" + img + ".jpg", n: Math.max(1, Math.ceil(cant)), sub: Math.max(1, Math.ceil(cant)) * pr.p}); };
  const paint = (k, label) => {
    const a = mid(q.A[k]); if (!a) return;
    const sill = k === "frente" && S.frente.pisos === 3;
    const conf = CONFIG.pintura[k], pr = sill ? conf.premium : conf[gama];
    const L = a * (sill ? CONFIG.silleta.manos : CONFIG.manos) / (sill ? CONFIG.silleta.rend : conf.rend) * 1.1;
    put(pr, `${label} · ${Math.round(L)} L`, L / pr.u, IMG[k]);
  };
  const wall = mid(q.A.paredes) + mid(q.A.frente), base = wall + mid(q.A.cielo);
  if (base){
    if (S.prob.humedad && q.humM2) put(X.humedad, `${X.humedad.para} · ${m2txt(q.humM2)}`, q.humM2 * 2 / X.humedad.rend / X.humedad.u, "humedad");
    if (S.prob.revoque && q.revM2) put(X.revoque, `${X.revoque.para} · ${m2txt(q.revM2)}`, q.revM2 / X.revoque.u, "revoque");
    if (S.prob.enduido) put(X.enduido, `${X.enduido.para} · ${Math.round(wall * .5)} L`, wall * .5 / X.enduido.u, "enduido");
    if (S.prob.fisuras) put(X.masilla, X.masilla.para, base / X.masilla.rend / X.masilla.u, "masilla");
    put(X.fijador, X.fijador.para, base / X.fijador.rend / X.fijador.u, "fijador");
  }
  paint("paredes", "Paredes"); paint("cielo", "Cielorrasos"); paint("frente", "Frente"); paint("rejas", "Rejas");
  if (q.total) put(X.kit, X.kit.para, 1, "kit");
  const sum0 = out.reduce((s,o) => s + o.sub, 0);
  return {out, sum: sum0};
}

const cotizador = {CONFIG, INIT, fmt, num, m2txt, mid, rnd, areas, quote, calcularMateriales};
if (typeof module !== "undefined" && module.exports) module.exports = cotizador;
else globalThis.CasaListaCotizador = cotizador;
})();
