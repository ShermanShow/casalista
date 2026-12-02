import cotizador from '../cotizador.js';

const { CONFIG, INIT, quote, calcularMateriales, fmt } = cotizador;
const trabajos = ['interior', 'frente', 'rejas'];
const gamas = ['economica', 'media', 'premium'];
const enRango = (n, min, max) => typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max;

export function cotizar(datos) {
  if (!datos || !trabajos.includes(datos.trabajo)) return { error: 'Indicá si es interior, frente o rejas.' };
  const { trabajo, m2, ambiente, frente, pisos, gama, estado } = datos;
  const s = INIT();
  s.trabajo = trabajo;
  if (gama != null) {
    if (!gamas.includes(gama)) return { error: '¿Preferís materiales de gama económica, media o premium?' };
    s.gama = gama;
  }
  if (!['buen_estado', 'requiere_preparacion'].includes(estado)) {
    return { error: 'Confirmá si la superficie está en buen estado o si necesita preparación.' };
  }
  for (const problema of Object.keys(s.prob)) {
    const valor = datos[problema];
    if (valor != null && typeof valor !== 'boolean') return { error: 'Confirmá qué reparaciones hay que incluir.' };
    s.prob[problema] = valor === true;
  }
  if (trabajo === 'rejas' && estado === 'requiere_preparacion') {
    return { error: 'La preparación especial de rejas se revisa con el equipo. Escribinos para que la evalúen.' };
  }
  if (estado === 'requiere_preparacion' && !Object.values(s.prob).some(Boolean)) {
    return { error: 'Precisá si hay fisuras, enduido, revoque roto o humedad.' };
  }
  if (estado === 'buen_estado' && Object.values(s.prob).some(Boolean)) return { error: 'Confirmá si hay que incluir esas reparaciones.' };
  for (const [problema, key] of [['revoque', 'revM2'], ['humedad', 'humM2']]) {
    const valor = datos[`${problema}_m2`];
    if (valor == null) continue;
    if (valor === 0 && !s.prob[problema]) continue;
    if (!s.prob[problema] || !enRango(valor, 0.01, 10000)) {
      return { error: `Confirmá si hay ${problema} y cuántos m² hay que tratar.` };
    }
    s[key] = valor;
  }
  if (trabajo === 'frente') {
    if (![1, 2, 3].includes(pisos)) return { error: '¿El frente es de planta baja, hasta dos pisos o de tres pisos o más?' };
    s.frente.pisos = pisos;
  }
  if (m2 != null) {
    if (!enRango(m2, 0.01, 10000)) return { error: 'Confirmá la superficie neta a pintar en m².' };
    s.modo = 'm2';
    s.m2 = m2;
  } else if (trabajo === 'interior' && ambiente && [ambiente.largo, ambiente.ancho, ambiente.alto].every((n) => enRango(n, 0.1, 100))) {
    const { largo: l, ancho: a, alto: h, puertas: p, ventanas: v, cielorraso } = ambiente;
    if (![p, v].every((n) => Number.isInteger(n) && enRango(n, 0, 100)) || typeof cielorraso !== 'boolean') {
      return { error: 'Confirmá la cantidad de puertas y ventanas y si incluimos el cielorraso.' };
    }
    const paredBruta = 2 * (l + a) * h;
    if (p * 1.8 + v * 1.5 - paredBruta > Number.EPSILON * paredBruta) {
      return { error: 'Las aberturas ocupan más que la superficie de las paredes. ¿Podés revisar las medidas?' };
    }
    s.rooms = [{ l, a, h, p, v }];
    s.cielo = cielorraso;
  } else if (trabajo === 'frente' && frente && [frente.ancho, frente.alto].every((n) => enRango(n, 0.1, 100))) {
    if (!Number.isInteger(frente.aberturas) || !enRango(frente.aberturas, 0, 100)) {
      return { error: 'Confirmá cuántas aberturas tiene el frente.' };
    }
    s.frente = { ancho: frente.ancho, alto: frente.alto, ab: frente.aberturas, pisos };
  } else return { error: 'Pasame los m² a pintar o las medidas disponibles en metros.' };

  const q = quote(s);
  if (!q.total) return { error: 'Las medidas no dejan superficie para pintar. ¿Podés revisarlas?' };
  const pared = q.A.paredes[1] + q.A.frente[1];
  const maxReparacion = pared + Number.EPSILON * Math.max(1, pared);
  if (s.revM2 > maxReparacion || s.humM2 > maxReparacion) {
    return { error: 'La superficie a reparar supera los m² de pared o frente a pintar.' };
  }
  const m = calcularMateriales(s, q);
  return {
    moneda: 'ARS', estimado: true, mano_de_obra: [q.lo, q.hi], materiales: m.sum,
    total: [q.lo + m.sum, q.hi + m.sum], visita: CONFIG.visita,
    superficies_m2: Object.fromEntries(Object.entries(q.A).filter(([, area]) => area[1]).map(([k, area]) => [k, Math.round(area[1] * 100) / 100])),
    productos: m.out.map(({ pr, n, sub }) => ({ nombre: pr.n, cantidad: n, subtotal: sub })),
    observaciones: q.flags,
  };
}

export function resumenCotizacion(q) {
  if (q.error) return q.error;
  const rango = ([min, max]) => min === max ? fmt(min) : `${fmt(min)} a ${fmt(max)}`;
  return `Estimado de Casa Lista en pesos argentinos. Mano de obra ${rango(q.mano_de_obra)} y materiales ${fmt(q.materiales)}. Total ${rango(q.total)}. El pintor confirma el precio en la visita. ${q.observaciones.join(' ')}`.trim();
}

export const perfil = `Sos el asistente virtual de Casa Lista, un servicio de cotización de pintura para CABA y GBA. Hablá en español rioplatense, con voseo y respuestas claras. Atendés pintura interior, frentes y rejas. Preguntá localidad, superficie y estado. Los m² de una foto son aproximados. Solicitá medidas reales para calcular. Nunca inventes tarifas, materiales, disponibilidad, visitas confirmadas ni links. La visita cuesta ${fmt(CONFIG.visita)} ARS y se descuenta al contratar. La reserva es ${Math.round(CONFIG.reserva * 100)}% de la mano de obra confirmada, con la visita descontada. Una persona confirma agenda y precio final. Los valores del sistema son orientativos.`;

export const promptChat = `${perfil}
Respondé exclusivamente con un objeto json como {"respuesta":"...", "accion":"texto"}.
Usá accion "audio" sólo si te piden una respuesta por audio. Si piden a una persona, presupuesto formal o coordinar una visita, usá accion "equipo".
Para calcular una cotización, usá accion "cotizar" con un objeto "datos". Trabajo: interior, frente o rejas. Entregá m2 o ambiente {largo,ancho,alto,puertas,ventanas,cielorraso} o frente {ancho,alto,aberturas}; frente requiere pisos (1 planta baja, 2 hasta dos pisos, 3 tres pisos o más). Estado: buen_estado o requiere_preparacion. Podés agregar fisuras, enduido, revoque, humedad (booleanos), revoque_m2, humedad_m2 y gama (economica, media, premium). Omití datos sin confirmar. Si las rejas requieren preparación especial, usá accion "equipo". No calcules precios por tu cuenta.
Si piden explícitamente una imagen de referencia de pintura, usá accion "imagen" con objeto "imagen": {descripcion, ancho_px, alto_px, usar_foto}. Marcá usar_foto como true solo si el cliente quiere una variante de la foto que adjuntó. Pedí ancho y alto si no los indicaron, o si no está claro si las medidas son en píxeles o metros. Nunca conviertas por tu cuenta medidas físicas a resolución ni prometas que un render respeta escala real. "descripcion" solo describe lo visual. Excluí nombres, teléfonos y direcciones.`;

export const promptLlamada = `${perfil}
Al atender presentate como asistente virtual de Casa Lista. Preguntá en qué podés ayudar. Usá una pregunta por turno. Para dar un rango llamá a la herramienta cotizar_casa_lista y leé el resultado. Para confirmar una visita o pedir atención humana, invitá a escribir al WhatsApp del mismo número y decir que quiere coordinar con el equipo. No prometas un envío ni una reserva. Si piden una simulación, indicá que la pueden solicitar por chat con el ancho y alto en píxeles.`;
