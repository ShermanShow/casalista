import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import cotizador from '../cotizador.js';
import { cotizar, resumenCotizacion } from './casa-lista.mjs';

const { CONFIG, INIT, areas, calcularMateriales, quote } = cotizador;
const buenEstado = { estado: 'buen_estado' };
const ambiente = { largo: 4, ancho: 3, alto: 2.5, puertas: 1, ventanas: 1, cielorraso: true };
const interior = { ...buenEstado, trabajo: 'interior', ambiente };

test('interior medido descuenta puertas y ventanas y permite incluir o excluir el cielorraso', () => {
  const conCielo = cotizar(interior);
  const sinCielo = cotizar({ ...interior, ambiente: { ...ambiente, cielorraso: false } });

  assert.deepEqual(conCielo.superficies_m2, { paredes: 31.7, cielo: 12 });
  assert.deepEqual(conCielo.mano_de_obra, [280_000, 355_000]);
  assert.equal(conCielo.materiales, 249_173);
  assert.deepEqual(conCielo.total, [529_173, 604_173]);
  assert.deepEqual(sinCielo.superficies_m2, { paredes: 31.7 });
  assert.equal(sinCielo.materiales, 157_213);
  assert.equal(conCielo.visita, CONFIG.visita);
  assert.equal(conCielo.moneda, 'ARS');
  assert.equal(conCielo.estimado, true);
});

test('m² explícitos preservan decimales y usan el margen de superficie conocida', () => {
  const resultado = cotizar({ ...buenEstado, trabajo: 'interior', m2: 45.25 });
  const web = quote({ ...INIT(), modo: 'm2', m2: '45,25' });

  assert.deepEqual(resultado.superficies_m2, { paredes: 45.25 });
  assert.deepEqual(resultado.mano_de_obra, [275_000, 335_000]);
  assert.deepEqual(resultado.mano_de_obra, [web.lo, web.hi]);
  assert.deepEqual(resultado.total, [432_213, 492_213]);
  assert.equal(web.k, 0.1);
});

test('el cálculo compartido suma ambientes y conserva entradas y resultados independientes', () => {
  const estado = INIT();
  estado.rooms = [
    { l: '4', a: '3', h: '2,5', p: '1', v: '1' },
    { l: '2,5', a: '3', h: '2,4', p: '0', v: '2' },
  ];
  const antes = structuredClone(estado);
  const q = quote(estado);
  const materiales = calcularMateriales(estado, q);
  assert.deepEqual(q.A, { paredes: [55.1, 55.1], cielo: [19.5, 19.5], frente: [0, 0], rejas: [0, 0] });
  assert.equal(q.k, 0.12);
  assert.equal(materiales.out.reduce((total, prod) => total + prod.sub, 0), materiales.sum);
  assert.deepEqual(estado, antes);
  assert.deepEqual(INIT().rooms, []);
});

test('fachadas respetan el recargo por altura, el sistema de silleta y las aberturas', () => {
  const frente = { ...buenEstado, trabajo: 'frente', m2: 48 };
  const baja = cotizar({ ...frente, pisos: 1 });
  const andamio = cotizar({ ...frente, pisos: 2 });
  const silleta = cotizar({ ...frente, pisos: 3 });

  assert.deepEqual(baja.mano_de_obra, [355_000, 435_000]);
  assert.deepEqual(andamio.mano_de_obra, [430_000, 525_000]);
  assert.match(andamio.observaciones.join(' '), /andamio/);
  assert.deepEqual(silleta.mano_de_obra, [1_470_000, 1_795_000]);
  assert.match(silleta.observaciones.join(' '), /hidrolavado.*3 manos/);
  assert.ok(silleta.productos.some(({ nombre, cantidad }) => nombre === CONFIG.pintura.frente.premium.n && cantidad === 2));
  const medidas = cotizar({ ...buenEstado, trabajo: 'frente', pisos: 2, frente: { ancho: 8, alto: 6, aberturas: 2 } });
  assert.deepEqual(medidas.superficies_m2, { frente: 44.4 });
  assert.match(cotizar({ ...frente, pisos: '2' }).error, /pisos/);
});

test('el mínimo aplica a ambos extremos incluso si el rango original lo cruza', () => {
  const minGeneral = (m2) => cotizar({ ...buenEstado, trabajo: 'interior', m2 });
  assert.deepEqual(minGeneral(1).mano_de_obra, [120_000, 120_000]);
  assert.deepEqual(minGeneral(19).mano_de_obra, [120_000, 140_000]);
  assert.match(minGeneral(19).observaciones[0], /trabajo mínimo/);
  assert.deepEqual(minGeneral(30).mano_de_obra, [180_000, 225_000]);

  const minSilleta = (m2) => cotizar({ ...buenEstado, trabajo: 'frente', pisos: 3, m2 });
  assert.deepEqual(minSilleta(10).mano_de_obra, [850_000, 850_000]);
  assert.deepEqual(minSilleta(27).mano_de_obra, [850_000, 1_010_000]);
  assert.match(minSilleta(27).observaciones[0], /mínimo con silleta/);
});

test('rejas incluyen esmalte y kit y derivan preparaciones que el cotizador no calcula', () => {
  const rejas = { ...buenEstado, trabajo: 'rejas', m2: 48 };
  const q = cotizar(rejas);
  assert.deepEqual(q.superficies_m2, { rejas: 48 });
  assert.deepEqual(q.mano_de_obra, [345_000, 420_000]);
  assert.deepEqual(q.productos.map(({ nombre, cantidad }) => [nombre, cantidad]), [
    [CONFIG.pintura.rejas.economica.n, 3], [CONFIG.aux.kit.n, 1],
  ]);
  const preparacion = cotizar({ ...rejas, estado: 'requiere_preparacion', enduido: true });
  assert.match(preparacion.error, /rejas.*equipo/);
  assert.equal(preparacion.total, undefined);
});

test('gama económica, media y premium conservan la mano de obra y cambian los productos', () => {
  const base = { ...buenEstado, trabajo: 'interior', m2: 48 };
  const economica = cotizar(base);
  const media = cotizar({ ...base, gama: 'media' });
  const premium = cotizar({ ...base, gama: 'premium' });

  assert.deepEqual(media.mano_de_obra, economica.mano_de_obra);
  assert.deepEqual(premium.mano_de_obra, economica.mano_de_obra);
  assert.ok(economica.materiales < media.materiales && media.materiales < premium.materiales);
  assert.ok(media.productos.some(({ nombre }) => nombre === CONFIG.pintura.paredes.media.n));
  assert.ok(premium.productos.some(({ nombre }) => nombre === CONFIG.pintura.paredes.premium.n));
  assert.match(cotizar({ ...base, gama: 'otra' }).error, /gama económica/);
});

test('revoque y humedad aceptan m² confirmados y estiman el 10% de la pared si no hay dato', () => {
  const medidas = { trabajo: 'interior', estado: 'requiere_preparacion', m2: 40, revoque: true, humedad: true };
  const estimado = cotizar(medidas);
  const confirmado = cotizar({ ...medidas, revoque_m2: 2, humedad_m2: 6 });

  assert.deepEqual(estimado.mano_de_obra, [370_000, 455_000]);
  assert.equal(estimado.productos.find((p) => p.nombre === CONFIG.aux.revoque.n).cantidad, 4);
  assert.equal(confirmado.productos.find((p) => p.nombre === CONFIG.aux.revoque.n).cantidad, 2);
  assert.match(confirmado.observaciones.join(' '), /primero hay que resolver la causa/);
  assert.equal(estimado.materiales, estimado.productos.reduce((s, p) => s + p.subtotal, 0));
  assert.equal(cotizar({ ...medidas, revoque_m2: null }).total[0], estimado.total[0]);
});

test('la superficie de reparación no puede usar m² de cielorraso para cubrir muros', () => {
  const conPreparacion = { ...interior, estado: 'requiere_preparacion', revoque: true, humedad: true };
  assert.match(cotizar({ ...conPreparacion, revoque_m2: 40 }).error, /supera los m² de pared/);
  assert.match(cotizar({ ...conPreparacion, humedad_m2: 32 }).error, /supera los m² de pared/);
  assert.deepEqual(cotizar({ ...conPreparacion, revoque_m2: 31.7, humedad_m2: 31.7 }).superficies_m2, { paredes: 31.7, cielo: 12 });
});

test('una medición de reparación inválida o contradictoria requiere aclaración', () => {
  const reparar = { ...interior, estado: 'requiere_preparacion', revoque: true };
  for (const valor of [0, -2, NaN, Infinity, '2,5', 10_001, {}, []]) {
    assert.match(cotizar({ ...reparar, revoque_m2: valor }).error, /cuántos m²/);
  }
  assert.match(cotizar({ ...interior, humedad_m2: 5 }).error, /Confirmá si hay humedad/);
  assert.match(cotizar({ ...interior, humedad: true }).error, /incluir esas reparaciones/);
  assert.match(cotizar({ ...reparar, fisuras: 'true' }).error, /qué reparaciones/);
});

test('limita tipos y valores antes de cotizar superficies explícitas', () => {
  const base = { ...buenEstado, trabajo: 'interior' };
  assert.match(cotizar(null).error, /interior/);
  assert.match(cotizar({ trabajo: 'terraza' }).error, /frente/);
  assert.match(cotizar({ trabajo: 'interior', m2: 40 }).error, /superficie está en buen estado/);
  for (const m2 of [0, -1, 0.001, 10_000.01, Infinity, -Infinity, NaN, '50', [], true]) {
    assert.match(cotizar({ ...base, m2 }).error, /superficie neta/);
  }
  assert.deepEqual(cotizar({ ...base, m2: 0.01 }).superficies_m2, { paredes: 0.01 });
  const grande = cotizar({ ...base, m2: 10000 });
  assert.deepEqual(grande.superficies_m2, { paredes: 10000 });
  assert.ok(grande.total.every(Number.isFinite));
});

test('no devuelve presupuesto con medidas imposibles ni cantidades ambiguas', () => {
  const frente = { ...buenEstado, trabajo: 'frente', pisos: 1 };
  assert.match(cotizar({ ...interior, ambiente: { ...ambiente, ventanas: 2.5 } }).error, /cantidad de puertas/);
  assert.match(cotizar({ ...interior, ambiente: { ...ambiente, cielorraso: 'sí' } }).error, /incluimos el cielorraso/);
  assert.match(cotizar({ ...interior, ambiente: { ...ambiente, puertas: 30 } }).error, /aberturas ocupan más/);
  assert.match(cotizar({ ...frente, frente: { ancho: 10, alto: 2, aberturas: -1 } }).error, /cuántas aberturas/);
  assert.match(cotizar({ ...frente, frente: { ancho: 2, alto: 1, aberturas: 2 } }).error, /no dejan superficie/);
  assert.match(cotizar({ ...interior, m2: -1 }).error, /superficie neta/);
});

test('foto con varias superficies conserva margen y rubros del cotizador web', () => {
  const estado = {
    ...INIT(), modo: 'foto', ai: {
      trabajos: [
        { tipo: 'interior', m2_min: 30, m2_max: 50 },
        { tipo: 'frente', m2_min: 20, m2_max: 25 },
        { tipo: 'rejas', m2_min: 4, m2_max: 8 },
      ],
      cielo_m2: 8,
    },
  };
  const q = quote(estado);
  assert.deepEqual(q.A, { paredes: [30, 50], cielo: [8, 8], frente: [20, 25], rejas: [4, 8] });
  assert.deepEqual(q.items.map(({ qty }) => qty), [40, 8, 22.5, 6]);
  assert.equal(q.k, 0.25);
  assert.deepEqual([q.lo, q.hi], [430_000, 715_000]);
  assert.match(q.flags.at(-1), /estimada desde la foto/);
  assert.ok(calcularMateriales(estado, q).out.some(({ pr }) => pr.n === CONFIG.pintura.rejas.economica.n));
});

test('foto tolera filas inválidas, infinito y rangos invertidos sin inflar superficies', () => {
  const estado = {
    ...INIT(), modo: 'foto', cielo: false, ai: {
      cielo_m2: 15,
      trabajos: [null, 0, { tipo: 'constructor', m2_max: 10 }, { tipo: { toString: null }, m2_max: 10 },
        { tipo: 'frente', m2_max: 'Infinity' }, { tipo: 'frente', m2_max: { toString: null } },
        { tipo: 'interior', m2_min: 30, m2_max: 20 }, { tipo: 'interior', m2_min: 0, m2_max: 5 },
        { tipo: 'rejas', m2_max: 12 }],
    },
  };
  assert.deepEqual(areas(estado), { paredes: [20, 35], cielo: [0, 0], frente: [0, 0], rejas: [12, 12] });
  assert.ok(Number.isFinite(quote(estado).hi));
  const legacy = { ...estado, ai: { trabajo: 'frente', m2_min: '30,5', m2_max: '40,5', trabajos: [] } };
  assert.deepEqual(areas(legacy).frente, [30.5, 40.5]);
  assert.equal(quote({ ...estado, ai: null }).total, 0);
});

test('el archivo servido al navegador calcula lo mismo que la importación de Node', () => {
  const browser = vm.createContext({});
  const fuente = readFileSync(new URL('../cotizador.js', import.meta.url), 'utf8');
  vm.runInContext(fuente, browser);
  const web = browser.CasaListaCotizador;
  const estado = { ...INIT(), modo: 'm2', m2: '72,5', trabajo: 'frente', frente: { pisos: 2 } };
  const q = quote(estado);
  const qWeb = web.quote(estado);
  assert.equal(JSON.stringify(qWeb), JSON.stringify(q));
  assert.equal(JSON.stringify(web.calcularMateriales(estado, qWeb)), JSON.stringify(calcularMateriales(estado, q)));
});

test('la respuesta al cliente anuncia un estimado y conserva las preguntas de validación', () => {
  const estimado = resumenCotizacion(cotizar(interior));
  assert.match(estimado, /Estimado de Casa Lista en pesos argentinos/);
  assert.match(estimado, /\$280\.000 a \$355\.000/);
  assert.match(estimado, /Total \$529\.173 a \$604\.173/);
  assert.match(estimado, /confirma el precio en la visita/);
  const invalido = cotizar({ ...interior, ambiente: {} });
  assert.equal(resumenCotizacion(invalido), invalido.error);
});

test('paridad y mínimos en 195 combinaciones de trabajos, alturas, superficies y gamas', () => {
  const trabajos = [
    { trabajo: 'interior' }, { trabajo: 'rejas' },
    { trabajo: 'frente', pisos: 1 }, { trabajo: 'frente', pisos: 2 }, { trabajo: 'frente', pisos: 3 },
  ];
  const superficies = [0.01, 0.15, 1, 5.2, 12, 17, 19, 22, 27, 33.9, 76, 120.5, 10000];
  for (const tipo of trabajos) {
    for (const gama of ['economica', 'media', 'premium']) {
      for (const m2 of superficies) {
        const bot = cotizar({ ...buenEstado, ...tipo, m2, gama });
        const estado = { ...INIT(), modo: 'm2', trabajo: tipo.trabajo, m2, gama };
        if (tipo.pisos) estado.frente.pisos = tipo.pisos;
        const web = quote(estado);
        assert.equal(bot.materiales, calcularMateriales(estado, web).sum);
        assert.deepEqual(bot.mano_de_obra, [web.lo, web.hi]);
        assert.deepEqual(bot.total, [web.lo + bot.materiales, web.hi + bot.materiales]);
        assert.ok(web.lo >= (tipo.pisos === 3 ? CONFIG.silleta.minimo : CONFIG.minimo));
        assert.ok(web.hi >= web.lo);
        assert.ok(bot.productos.every((p) => Number.isInteger(p.cantidad) && p.cantidad > 0 && Number.isFinite(p.subtotal)));
      }
    }
  }
});
