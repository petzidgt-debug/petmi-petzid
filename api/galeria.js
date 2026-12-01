const SUPABASE_URL = 'https://ilcreewilnkchvozicyp.supabase.co';
const SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImlsY3JlZXdpbG5rY2h2b3ppY3lwIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzgwMDU3NTIsImV4cCI6MjA5MzU4MTc1Mn0.X5QoGsMIKU0oWd0q0qvKYxlbb1tZfMvttBxOwL0BCoM';
// La llave de servicio se lee primero de la variable de Vercel SUPABASE_SERVICE_KEY. Ya no hay ninguna llave de servicio escrita en este archivo.
const SUPABASE_SERVICE_KEY = String(process.env.SUPABASE_SERVICE_KEY || '').trim();

// ── Interruptor de la reserva de bandanas de la Carrera ──────────────────
// Está en false porque la carrera ya pasó: la acción pública crearReservaCarrera se niega a crear reservas y,
// sobre todo, a GENERAR CUPONES de tienda (15 % o 25 %). Para reabrirla en otra carrera: ponlo en true,
// restaura carrera-reserva.html desde el historial de GitHub y quita las redirecciones de vercel.json.
const CARRERA_RESERVAS_ABIERTAS = false;

// Marca de versión: se ve abriendo /api/galeria en el navegador. Sirve para comprobar en 5 segundos si un despliegue nuevo ya está en línea.
const GALERIA_VERSION = '2026-11-17-a';

// ── Web Push (notificaciones) ───────────────────────────────
const webpush = require('web-push');
const dns = require('dns').promises;
const crypto = require('crypto');
// Llaves de las notificaciones push: primero las variables VAPID_PUBLIC_KEY y VAPID_PRIVATE_KEY de Vercel; los valores escritos aquí son un
// respaldo TEMPORAL (se quitan en el Paso 2). Si una variable estuviera mal escrita, se usa el respaldo en vez de tumbar todo el servidor.
(function () {
  const correo = 'mailto:revistapetmi@gmail.com', pubRespaldo = 'BETkQ-teJGtPmnLMFc0OC6HqFvhFoMZySxoywrKincHOJIoixLxuDUSD5RelsWYQiq32p2wuRgn9StrCOcYhD8U', privRespaldo = 'QR9-huYL22s0wrUpc6Ou_kCAW86LfCOYqXZJY5bzx40';
  try { webpush.setVapidDetails(correo, process.env.VAPID_PUBLIC_KEY || pubRespaldo, process.env.VAPID_PRIVATE_KEY || privRespaldo); }
  catch (e) { console.error('VAPID: las variables no son válidas, se usa el respaldo:', e.message); webpush.setVapidDetails(correo, pubRespaldo, privRespaldo); }
})();

// Manda un push a todas las suscripciones guardadas de un uid.
// Si se pasa "categoria" (ej. 'notif_amigos'), primero revisa si esa
// mascota tiene esa categoría activada — si la desactivó, no manda nada.
// Si una suscripción ya no es válida (410/404 — el usuario desinstaló
// o revocó permiso), se borra sola de la tabla.
async function _enviarPush(uidMascota, payload, categoria) {
  try {
    if (categoria) {
      const rPref = await fetch(
        SUPABASE_URL + '/rest/v1/mascotas?uid=eq.' + encodeURIComponent(uidMascota) + '&select=' + categoria,
        { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
      );
      const prefRows = await rPref.json();
      const pref = prefRows && prefRows[0];
      if (pref && pref[categoria] === false) return; // el usuario desactivó esta categoría
    }
    const r = await fetch(
      SUPABASE_URL + '/rest/v1/push_subscriptions?uid_mascota=eq.' + encodeURIComponent(uidMascota) + '&select=id,endpoint,p256dh,auth',
      { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
    );
    const subs = await r.json();
    if (!Array.isArray(subs) || !subs.length) return;

    await Promise.all(subs.map(async (s) => {
      const subscription = { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } };
      try {
        await webpush.sendNotification(subscription, JSON.stringify(payload));
      } catch (err) {
        if (err.statusCode === 410 || err.statusCode === 404) {
          // Suscripción muerta — borrarla
          await fetch(SUPABASE_URL + '/rest/v1/push_subscriptions?id=eq.' + s.id, {
            method: 'DELETE',
            headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
          }).catch(() => {});
        } else {
          console.error('Push error uid ' + uidMascota + ':', err.message);
        }
      }
    }));
  } catch (e) {
    console.error('_enviarPush error:', e.message);
  }
}

// Elige 2 ganadores al azar entre quienes participaron en la quiniela,
// la primera vez que se llama — y guarda la elección en la tabla
// "config" para que sea consistente para todos los que pregunten después.
// Usa on_conflict=clave con ignore-duplicates: si 2 peticiones llegan
// casi al mismo tiempo, solo una "gana" el insert, y ambas terminan
// leyendo el mismo resultado final guardado (sin condición de carrera).
async function _obtenerOElegirGanadoresSorteo() {
  const rConf = await fetch(
    SUPABASE_URL + '/rest/v1/config?clave=eq.sorteo_ganadores&select=valor',
    { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
  );
  const confRows = await rConf.json();
  if (Array.isArray(confRows) && confRows.length && confRows[0].valor) {
    return confRows[0].valor.split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
  }

  // Calcular el Top 3 (mismo criterio que wc_ranking: puntos, luego aciertos)
  // para excluirlo del sorteo — quien ya va ganando por su desempeño no
  // debe llevarse también el premio sorpresa.
  let top3Emails = [];
  try {
    const PAGE = 1000;
    let allPreds = [], offset = 0, keepGoing = true;
    while (keepGoing) {
      const rP = await fetch(
        SUPABASE_URL + '/rest/v1/wc_predicciones?select=email,puntos,acerto&acerto=not.is.null&limit=' + PAGE + '&offset=' + offset,
        { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
      );
      const page = await rP.json();
      if (!Array.isArray(page) || page.length === 0) { keepGoing = false; break; }
      allPreds = allPreds.concat(page);
      if (page.length < PAGE) keepGoing = false;
      offset += PAGE;
    }
    const byEmail = {};
    allPreds.forEach(p => {
      const em = (p.email || '').toLowerCase();
      if (!em) return;
      if (!byEmail[em]) byEmail[em] = { email: em, puntos: 0, aciertos: 0 };
      byEmail[em].puntos += (p.puntos || 0);
      byEmail[em].aciertos += (p.acerto ? 1 : 0);
    });
    top3Emails = Object.values(byEmail)
      .sort((a, b) => b.puntos - a.puntos || b.aciertos - a.aciertos)
      .slice(0, 3)
      .map(x => x.email);
  } catch (e) { /* si falla, simplemente no se excluye a nadie */ }

  const rEmails = await fetch(
    SUPABASE_URL + '/rest/v1/wc_predicciones?select=email',
    { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
  );
  const emailRows = await rEmails.json();
  const unicos = [...new Set((Array.isArray(emailRows) ? emailRows : []).map(r => (r.email || '').toLowerCase()).filter(Boolean))]
    .filter(e => !top3Emails.includes(e));
  if (unicos.length < 2) return [];

  for (let i = unicos.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [unicos[i], unicos[j]] = [unicos[j], unicos[i]];
  }
  const elegidos = unicos.slice(0, 2);

  await fetch(SUPABASE_URL + '/rest/v1/config?on_conflict=clave', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY,
      'Prefer': 'resolution=ignore-duplicates,return=minimal'
    },
    body: JSON.stringify({ clave: 'sorteo_ganadores', valor: elegidos.join(',') })
  }).catch(() => {});

  const rFinal = await fetch(
    SUPABASE_URL + '/rest/v1/config?clave=eq.sorteo_ganadores&select=valor',
    { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
  );
  const finalRows = await rFinal.json();
  if (Array.isArray(finalRows) && finalRows.length && finalRows[0].valor) {
    return finalRows[0].valor.split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
  }
  return elegidos;
}

// ── Envío de código OTP por correo ──────────────────────────────
// Usado tanto por el login "No recuerdo el nombre" como por la
// verificación de voto sin cuenta del concurso.
//
// Orden de intento (7 sep):
// 1. Wix Email Transmissions API — cuota de 5,000 correos/mes (muy
//    por encima del límite diario de Gmail). Requiere WIX_API_KEY
//    configurada en Vercel (Settings → Environment Variables). Sin
//    esa variable, se salta directo a Gmail.
// 2. Gmail/Apps Script — respaldo si Wix no está configurado, o si
//    la llamada a Wix falla por cualquier razón.
// Se limpia por si en Vercel se pegó con comillas, espacios o "Bearer" (Wix la rechaza con 403 si no es la llave sola).
const WIX_API_KEY = String(process.env.WIX_API_KEY || '').trim().replace(/^["'`]+|["'`]+$/g, '').replace(/^Bearer\s+/i, '').trim();
const WIX_SITE_ID = '25b3d584-29fb-4861-b757-d9640d37c01f';
const WIX_SENDER_NAME = 'PETmi';
const WIX_SENDER_EMAIL = 'info@revistapetmi.com'; // remitente ya verificado en Wix
const APPS_SCRIPT_OTP_URL = 'https://script.google.com/macros/s/AKfycbxrE4a8FX3e1FWPfKeNjMPzBWPKiJl94MaHa0sQFVVJgJzKCYkwH60A_N_zFrqihDWt/exec';

function _htmlOTP(saludo, code) {
  return '<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body>'
    + '<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto">'
    + '<div style="background:#1a1a2e;padding:28px;text-align:center;border-radius:12px 12px 0 0">'
    + '<div style="display:inline-block;background:#fff;border-radius:12px;padding:8px 18px"><img src="https://app.revistapetmi.com/logopetmi.png" alt="PetMi" style="height:36px;width:auto;display:block"></div>'
    + '</div>'
    + '<div style="background:#fff;padding:28px;border:1px solid #eee">'
    + '<h2 style="color:#1a1a2e;margin-top:0;text-align:center">Tu código de verificación</h2>'
    + '<p style="color:#555;line-height:1.7;font-size:14px;text-align:center">' + saludo + ' Usa este código para continuar — es válido por 10 minutos.</p>'
    + '<div style="text-align:center;margin:24px 0"><span style="display:inline-block;background:#f8f8f8;border-radius:12px;padding:16px 28px;font-size:32px;font-weight:900;letter-spacing:8px;color:#1a1a2e">' + code + '</span></div>'
    + '<p style="text-align:center;color:#999;font-size:12px">Si tú no pediste este código, puedes ignorar este correo con confianza.</p>'
    + '<p style="color:#aaa;font-size:12px;margin-top:24px">Con amor, el equipo de PetMi</p>'
    + '</div>'
    + '<div style="background:#F5C842;padding:12px;text-align:center;border-radius:0 0 12px 12px">'
    + '<p style="margin:0;font-size:12px;color:#555">PetMi Guatemala</p>'
    + '</div></div></body></html>';
}

async function _enviarOTPPorWix(email, code, dueno, etiquetaLog) {
  if (!WIX_API_KEY) return { ok: false, error: 'WIX_API_KEY no configurada' };
  const saludo = dueno ? ('Hola ' + dueno + '!') : 'Hola!';
  try {
    const r = await fetch('https://www.wixapis.com/email-transmissions/v1/email-transmissions/send', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': WIX_API_KEY,
        'wix-site-id': WIX_SITE_ID
      },
      body: JSON.stringify({
        emailTransmission: {
          emailSubject: 'Tu código de verificación: ' + code,
          emailHtmlContent: _htmlOTP(saludo, code),
          senderName: WIX_SENDER_NAME,
          senderEmailAddress: WIX_SENDER_EMAIL,
          toRecipients: [{ emailAddress: email }],
          type: 'TRANSACTIONAL'
        },
        idempotencyKey: crypto.randomUUID()
      })
    });
    const bodyTxt = await r.text();
    console.log((etiquetaLog || 'enviarOTP') + ' -> Wix status:', r.status, '| respuesta:', bodyTxt);
    if (!r.ok) {
      let parsed; try { parsed = JSON.parse(bodyTxt); } catch(e) { parsed = null; }
      return { ok: false, error: (parsed && parsed.message) || 'No se pudo enviar por Wix' };
    }
    return { ok: true };
  } catch(eWix) {
    console.error((etiquetaLog || 'enviarOTP') + ' -> Wix error:', eWix.message);
    return { ok: false, error: 'Error de conexión con Wix' };
  }
}

// ── Seguimiento de clics en correos (2 oct) ───────────────────────────
const _HOSTS_CORREO = ['app.revistapetmi.com', 'www.revistapetmi.com', 'revistapetmi.com'];
const _UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Solo se redirige a páginas de PetMi (evita que alguien use este link para llevar a otro sitio).
function _destinoCorreoPermitido(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === 'https:' && _HOSTS_CORREO.indexOf(u.hostname.toLowerCase()) >= 0;
  } catch (e) { return false; }
}

// Clics automáticos (antivirus, vistas previas, robots): se guardan aparte y no cuentan.
function _esBotCorreo(ua) {
  const s = String(ua || '').trim().toLowerCase();
  if (!s) return true;
  return /bot|crawl|spider|preview|prefetch|scanner|headless|python|curl|wget|proxy|mimecast|proofpoint|barracuda|symantec|trendmicro|safelinks|facebookexternalhit|slurp/.test(s);
}

function _agregarUtmCorreo(url, campana, boton) {
  if (url.indexOf('utm_source=') >= 0) return url;
  const partes = url.split('#');
  const sep = partes[0].indexOf('?') >= 0 ? '&' : '?';
  return partes[0] + sep + 'utm_source=email&utm_medium=petmi&utm_campaign=' + encodeURIComponent(campana)
    + '&utm_content=' + encodeURIComponent(boton) + (partes.length > 1 ? '#' + partes.slice(1).join('#') : '');
}

// Link con seguimiento: app.revistapetmi.com/r/<id del envío>?c=campaña&b=botón&to=destino
function _linkRastreado(envioId, campana, boton, destino) {
  return 'https://app.revistapetmi.com/r/' + envioId + '?c=' + encodeURIComponent(campana)
    + '&b=' + encodeURIComponent(boton) + '&to=' + encodeURIComponent(_agregarUtmCorreo(destino, campana, boton));
}

// Anota un envío en email_envios. Nunca detiene ni rompe el envío si falla.
async function _registrarEnvioCorreo(fila) {
  try {
    const r = await fetch(SUPABASE_URL + '/rest/v1/email_envios', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
      body: JSON.stringify(fila)
    });
    if (!r.ok) console.error('email_envios falló:', r.status, await r.text().catch(() => ''));
  } catch (e) { console.error('email_envios error:', e.message); }
}

// Lee TODAS las filas de una consulta (Supabase entrega máximo 1000 por vez).
async function _leerTodoSupabase(tabla, query, max) {
  const filas = [];
  for (let offset = 0; offset < max; offset += 1000) {
    const r = await fetch(SUPABASE_URL + '/rest/v1/' + tabla + '?' + query + '&limit=1000&offset=' + offset, {
      headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
    });
    const lote = await r.json().catch(() => null);
    if (!Array.isArray(lote)) return null;
    filas.push.apply(filas, lote);
    if (lote.length < 1000) break;
  }
  return filas;
}

// ── Catálogo para Meta y páginas de producto (2 oct) ───────────────────
const _TIENDA_BASE = 'https://app.revistapetmi.com';
const _WHATSAPP_TIENDA = '50237673927';   // el mismo de tienda.html
const _COLUMNAS_FEED_META = ['id', 'title', 'description', 'availability', 'condition', 'price', 'link', 'image_link', 'brand',
  'additional_image_link', 'google_product_category', 'product_type', 'custom_label_0', 'custom_label_1'];

function _textoPlano(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }

function _urlFoto(u) {
  const s = String(u || '').trim();
  if (/^https?:\/\//i.test(s)) return s;
  if (s.charAt(0) === '/') return _TIENDA_BASE + s;
  return null;
}

// Foto principal + fotos adicionales, sin repetir y con URL completa.
function _fotosProductoServidor(p) {
  const fotos = [];
  function add(u) { const f = _urlFoto(u); if (f && fotos.indexOf(f) < 0) fotos.push(f); }
  add(p.imagen);
  let extra = p.imagenes;
  if (typeof extra === 'string') { try { extra = JSON.parse(extra); } catch (e) { extra = []; } }
  if (Array.isArray(extra)) extra.forEach(add);
  return fotos.slice(0, 11);
}

function _agotadoProducto(p) { return p.stock != null && Number(p.stock) <= 0; }

async function _productosActivosTienda() {
  const r = await fetch(SUPABASE_URL + '/rest/v1/tienda_productos?activo=eq.true&select=*&order=categoria.asc,orden.asc', {
    headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
  });
  const data = await r.json().catch(() => null);
  return Array.isArray(data) ? data : null;
}

// Una fila del catálogo de Meta, o el motivo por el que el producto no se puede incluir.
function _filaFeedMeta(p) {
  const nombre = _textoPlano(p.nombre);
  if (!nombre) return { motivo: 'Sin nombre' };
  const precio = Number(p.precio);
  if (!(precio > 0)) return { motivo: 'Sin precio (Meta lo exige)' };
  const fotos = _fotosProductoServidor(p);
  if (!fotos.length) return { motivo: 'Sin foto (Meta lo exige)' };
  let desc = _textoPlano(p.descripcion);
  // Meta pide que la descripción sea distinta del título.
  if (!desc || desc.toLowerCase() === nombre.toLowerCase()) desc = nombre + ' — disponible en la tienda de PetMi Guatemala.';
  return { fila: {
    id: String(p.id),
    title: nombre.substring(0, 150),
    description: desc.substring(0, 5000),
    availability: _agotadoProducto(p) ? 'out of stock' : 'in stock',
    condition: String(p.condicion || '').toLowerCase() === 'usado' ? 'used' : 'new',
    price: precio.toFixed(2) + ' GTQ',
    link: _TIENDA_BASE + '/producto/' + encodeURIComponent(String(p.id)),
    image_link: fotos[0],
    brand: _textoPlano(p.marca).substring(0, 100) || 'PetMi',
    additional_image_link: fotos.slice(1, 11).join(','),
    google_product_category: 'Animals & Pet Supplies > Pet Supplies',
    product_type: _textoPlano(p.categoria) || 'Tienda',
    custom_label_0: _textoPlano(p.especie),
    custom_label_1: p.envio_incluido ? 'envio_incluido' : ''
  } };
}

function _csvCelda(v) { return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"'; }

// Página pública de un producto: lo que ven Meta, Instagram y WhatsApp al compartir el link,
// y las personas que abren el link. Todo el texto se escapa.
function _htmlProductoPublico(p) {
  const e = _escHtmlCorreo;
  const nombre = _textoPlano(p.nombre);
  const fotos = _fotosProductoServidor(p);
  const precio = Number(p.precio) > 0 ? Number(p.precio) : null;
  const agotado = _agotadoProducto(p);
  const usado = String(p.condicion || '').toLowerCase() === 'usado';
  const marca = _textoPlano(p.marca) || 'PetMi';
  const descripcion = String(p.descripcion || '').trim();
  const url = _TIENDA_BASE + '/producto/' + encodeURIComponent(String(p.id));
  const resumen = (_textoPlano(descripcion) || (nombre + ' — disponible en la tienda de PetMi Guatemala.')).substring(0, 200);
  const tiendaUrl = '/tienda.html?p=' + encodeURIComponent(String(p.id)) + '&utm_source=producto_web&utm_medium=link';
  const waUrl = 'https://wa.me/' + _WHATSAPP_TIENDA + '?text=' + encodeURIComponent('Hola! Quiero pedir: ' + nombre);

  const ld = { '@context': 'https://schema.org', '@type': 'Product', name: nombre, description: resumen, sku: String(p.id),
    image: fotos, brand: { '@type': 'Brand', name: marca }, category: _textoPlano(p.categoria) || undefined,
    itemCondition: usado ? 'https://schema.org/UsedCondition' : 'https://schema.org/NewCondition' };
  if (precio) ld.offers = { '@type': 'Offer', url: url, priceCurrency: 'GTQ', price: precio.toFixed(2),
    availability: agotado ? 'https://schema.org/OutOfStock' : 'https://schema.org/InStock',
    itemCondition: ld.itemCondition };
  const ldJson = JSON.stringify(ld).replace(/</g, '\\u003c');

  const og = [
    ['og:type', 'product'], ['og:site_name', 'Tienda PetMi'], ['og:title', nombre + (precio ? ' — Q' + precio.toFixed(2) : '')],
    ['og:description', resumen], ['og:url', url]
  ];
  if (fotos[0]) { og.push(['og:image', fotos[0]]); og.push(['og:image:alt', nombre]); }
  if (precio) { og.push(['product:price:amount', precio.toFixed(2)]); og.push(['product:price:currency', 'GTQ']); }
  og.push(['product:availability', agotado ? 'out of stock' : 'in stock']);
  og.push(['product:condition', usado ? 'used' : 'new']);
  og.push(['product:brand', marca]);

  const slides = fotos.length
    ? fotos.map(function (f, i) { return '<div class="slide"><img src="' + e(f) + '" alt="' + e(nombre) + '"' + (i ? ' loading="lazy"' : '') + '></div>'; }).join('')
    : '<div class="slide"><div class="ph">&#128062;</div></div>';
  const envio = p.envio_incluido ? '<span class="tag tag-envio">&#128666; Env&iacute;o incluido</span>' : '';
  const cond = '<span class="tag ' + (usado ? 'tag-usado' : 'tag-nuevo') + '">' + (usado ? 'Usado' : 'Nuevo') + '</span>';
  const stock = agotado ? '<div class="agotado">Agotado por ahora</div>'
    : (p.stock != null && Number(p.stock) > 0 && Number(p.stock) <= 3 ? '<div class="pocos">&iexcl;Solo quedan ' + Number(p.stock) + '!</div>' : '');

  return '<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<title>' + e(nombre) + ' — Tienda PetMi</title><meta name="description" content="' + e(resumen) + '">'
    + '<link rel="canonical" href="' + e(url) + '"><link rel="icon" href="/favico.jpg" type="image/jpeg">'
    + og.map(function (t) { return '<meta property="' + t[0] + '" content="' + e(t[1]) + '">'; }).join('')
    + '<meta name="twitter:card" content="summary_large_image">'
    + '<script type="application/ld+json">' + ldJson + '</script>'
    + '<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:Arial,sans-serif;background:#f8f7f4;color:#1a1a2e}'
    + '.wrap{max-width:480px;margin:0 auto;background:#fff;min-height:100vh}.bar{padding:12px 16px;border-bottom:1px solid #eee;display:flex;align-items:center;gap:8px}'
    + '.bar a{color:#00838f;font-weight:800;font-size:14px;text-decoration:none}.gal{position:relative;background:#f4efe9}'
    + '.track{display:flex;overflow-x:auto;scroll-snap-type:x mandatory;scrollbar-width:none}.track::-webkit-scrollbar{display:none}'
    + '.slide{flex:0 0 100%;scroll-snap-align:center;aspect-ratio:1;display:flex;align-items:center;justify-content:center}'
    + '.slide img{width:100%;height:100%;object-fit:contain}.ph{font-size:80px}.cnt{position:absolute;top:12px;right:12px;background:rgba(0,0,0,.55);color:#fff;font-size:11.5px;font-weight:700;padding:4px 10px;border-radius:99px}'
    + '.body{padding:18px 18px 28px}.tags{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px}.tag{font-size:11px;font-weight:700;padding:4px 10px;border-radius:99px}'
    + '.tag-nuevo{background:#e3f4e5;color:#2e7d32}.tag-usado{background:#1a1a2e;color:#fff}.tag-envio{background:#e0f7f7;color:#00838f}'
    + 'h1{font-size:21px;line-height:1.25;margin-bottom:6px}.precio{font-size:24px;font-weight:900;color:#00B4B4;margin-bottom:10px}'
    + '.agotado{color:#c0392b;font-weight:800;margin-bottom:10px}.pocos{color:#d35400;font-weight:800;margin-bottom:10px;font-size:13px}'
    + '.desc{font-size:14px;color:#555;line-height:1.65;white-space:pre-wrap;margin:12px 0 20px}'
    + '.cta{display:block;text-align:center;background:#1a1a2e;color:#fff;text-decoration:none;font-weight:900;font-size:15px;padding:15px;border-radius:99px;margin-bottom:10px}'
    + '.wa{display:block;text-align:center;background:#25D366;color:#fff;text-decoration:none;font-weight:900;font-size:15px;padding:15px;border-radius:99px}'
    + '.foot{text-align:center;font-size:11.5px;color:#999;padding:14px}</style></head><body><div class="wrap">'
    + '<div class="bar"><a href="/tienda.html">&larr; Tienda PetMi</a></div>'
    + '<div class="gal"><div class="track" id="track">' + slides + '</div>' + (fotos.length > 1 ? '<div class="cnt" id="cnt">1/' + fotos.length + '</div>' : '') + '</div>'
    + '<div class="body"><div class="tags">' + cond + envio + '</div><h1>' + e(nombre) + '</h1>'
    + '<div class="precio">' + (precio ? 'Q' + precio.toFixed(2) : 'Consultar precio') + '</div>' + stock
    + (descripcion ? '<div class="desc">' + e(descripcion) + '</div>' : '<div style="height:14px"></div>')
    + (agotado ? '' : '<a class="cta" href="' + e(tiendaUrl) + '">&#128722; Comprar en la tienda</a>')
    + '<a class="wa" id="wa" href="' + e(waUrl) + '" target="_blank" rel="noopener">&#128172; ' + (agotado ? 'Consultar disponibilidad' : 'Pedir por WhatsApp') + '</a></div>'
    + '<div class="foot">PetMi Guatemala &middot; app.revistapetmi.com</div></div>'
    + '<script>(function(){var t=document.getElementById("track"),c=document.getElementById("cnt");if(t&&c){t.addEventListener("scroll",function(){var i=Math.round(t.scrollLeft/t.clientWidth);c.textContent=(i+1)+"/"+t.children.length;});}'
    + 'var wa=document.getElementById("wa");if(wa){wa.addEventListener("click",function(){try{fetch("/api/galeria?action=registrarPedido",{method:"POST",headers:{"Content-Type":"application/json"},keepalive:true,body:JSON.stringify({producto:' + JSON.stringify(nombre).replace(/</g, '\\u003c') + ',origen:"producto_web"})});}catch(e){}});}})();</script>'
    + '</body></html>';
}

const _ENTREGA_ESTADOS = ['por_confirmar', 'confirmado', 'en_camino', 'entregado', 'problema'];
const _EVENTOS_PAGO_OK = ['bank_transfer_intent.succeeded', 'payment_intent.succeeded', 'balance_intent.succeeded'];

// ═══ Administrador de correos MK (uno por semana) ═══════════════════════
const _AUDIENCIAS_MK = ['todos', 'nunca_volvieron', 'inactivos_30', 'perros', 'gatos', 'zona', 'raza', 'cumple', 'adoptados', 'premium', 'sin_foto'];

// Estas acciones pueden escribirle a TODA la base de usuarios, así que exigen una clave que el Admin manda
// en el encabezado x-admin-key. Cómo se comprueba:
//   1) Si Vercel tiene la variable ADMIN_API_KEY, manda ella.
//   2) Si no, la comprueba la base de datos contra una HUELLA bcrypt (configurar_clave_admin.sql): la clave
//      nunca se guarda, y 10 fallos desde una misma dirección bloquean 15 minutos.
// Ante cualquier duda o error, NO deja pasar.
// Acciones que SOLO usan las páginas de administración (se comprobó, una por una, que ninguna página pública ni Apps Script las llama).
// Sin la clave de administración (cabecera x-admin-key) no pasan. NO incluye enviarPushExterno, que sí llama Apps Script (Paso 2).
const _ACCIONES_SOLO_ADMIN = new Set([
  'getEventosAdmin',
  'eliminarEvento',
  'getLugaresAdmin',
  'eliminarLugar',
  'getConcursoEntradasAdmin',
  'eliminarConcursoEntrada',
  'marcarBandanaEntregada',
  'marcarSorteoGanador',
  'resetearSorteoCarrera',
  'eliminarReservaCarrera',
  'eliminarWazuCliente',
  'marcarClienteContactado',
  'marcarWazuPromoContactado',
  'eliminarWazuPromo',
  'actualizarWazuPromoTelefono',
  'actualizarEntregaPedido',
  'marcarPedidoPagadoManual',
  'cancelarPedidoPendiente',
  'eliminarMascotaAdmin',
  'enviarMensajeDirectoAdmin',
  'marcarWazuContactado',
  'sortearGanadorConcurso',
  'verSorteoGanadores',
  'guardarSinonimoRaza',
  'getAlimentosUsadosAdmin',
  'guardarAlimentoCatalogo',
  'actualizarPedido',
  'guardarSinonimoAlimento',
  'getPromoCumpleProductosAdmin',
  'getProductosTiendaAdmin',
  'crearProductoTienda',
  'actualizarProductoTienda',
  'eliminarProductoTienda',
  'getReglasSaludAdmin',
  'crearReglaSalud',
  'actualizarReglaSalud',
  'eliminarReglaSalud',
  'getCondicionesAdmin',
  'crearCondicion',
  'actualizarCondicion',
  'eliminarCondicion',
  'getRuletaPremiosAdmin',
  'crearRuletaPremio',
  'actualizarRuletaPremio',
  'eliminarRuletaPremio',
  'wc_marcarResultado',
  'getInscripcionesCarreraAdmin',
  'getLeadsConcursoAdmin',
  'deletePromo',
  'eliminarSinonimoRaza',
  'eliminarSinonimoAlimento',
  'elegirAmigoSemana',
  'getAvisosPendientes',
  'getAvisosAprobados',
  'editarAviso',
  'rechazarAviso',
  'syncMascotas',
  'getEventosPendientes',
  'toggleEvento',
  'toggleLugar',
  'toggleConcursoEntrada',
  'getCarreraReservas',
  'getWazuClientes',
  'getWazuPromos',
  'crearWazuPromo',
  'feedMetaResumen',
  'getPedidosOnline',
  'getRuletaWazuGiros',
  'activarPremium',
  'desactivarPremium',
  'pausarPublicacion',
  'getSinonimosRaza',
  'getPedidosTienda',
  'togglePromoCumpleProducto',
  'getRuletaGiros',
  'createPromo',
  'updatePromo',
  'activarPremiumGratis',
  'getAfiliados',
  'getUsuariosNuncaVolvieron',
  'getConversaciones',
  'adminPing',
  'sb',
  'getOrganizadoresAdmin',
  'bloquearOrganizador'
]);

async function _adminAutorizado(req, res) {
  // Al rechazar se pone ADEMÁS la cabecera X-Admin-Auth: denied: así las páginas detectan "clave faltante o incorrecta" sin tener que
  // leer el cuerpo de cada respuesta (algunas son enormes).
  const rechazar = function (cuerpo) { try { res.setHeader('X-Admin-Auth', 'denied'); } catch (e) {} res.status(200).json(cuerpo); return false; };
  const dada = String((req.headers && req.headers['x-admin-key']) || '');
  const deVercel = process.env.ADMIN_API_KEY || '';
  if (deVercel) {
    const a = Buffer.from(dada), b = Buffer.from(deVercel);
    if (a.length === b.length && require('crypto').timingSafeEqual(a, b)) return true;
    return rechazar({ ok: false, error: 'no_autorizado' });
  }
  const falta = function (mensaje) { return rechazar({ ok: false, error: 'falta_clave_servidor', mensaje: mensaje }); };
  if (!SUPABASE_SERVICE_KEY) return falta('Falta la variable SUPABASE_SERVICE_KEY en Vercel (Settings → Environment Variables), y después un Redeploy.');
  const h = (req && req.headers) || {};
  const ip = String(h['x-real-ip'] || String(h['x-forwarded-for'] || '').split(',')[0] || '').trim() || 'desconocida';
  let estado = null;
  try {
    const r = await fetch(SUPABASE_URL + '/rest/v1/rpc/admin_verificar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY },
      body: JSON.stringify({ p_clave: dada.slice(0, 200), p_ip: ip })
    });
    if (r.ok) estado = await r.json();
  } catch (e) { estado = null; }
  if (estado === 'ok') return true;
  if (estado === 'incorrecta') return rechazar({ ok: false, error: 'no_autorizado' });
  if (estado === 'bloqueado') return rechazar({ ok: false, error: 'bloqueado', mensaje: 'Demasiados intentos con una clave incorrecta. Espera 15 minutos e inténtalo de nuevo.' });
  if (estado === 'sin_clave') return falta('Falta crear la clave de administración: corre configurar_clave_admin.sql en Supabase.');
  return falta('No se pudo verificar la clave. Revisa que corriste configurar_clave_admin.sql en Supabase.');
}

// Mensajes que PetMi mandó por el chat interno, agrupados por texto, con cuántas PERSONAS (no mascotas) lo leyeron.
// Una persona con varias mascotas cuenta una vez, y lo leyó si abrió la conversación en cualquiera de ellas.
async function _gruposChatOficialMK() {
  const lecturas = await Promise.all([
    _leerTodoSupabase('conversaciones', 'uid_emisor=eq.PETMI-OFICIAL&select=uid_receptor,mensaje,leido,created_at&order=created_at.desc', 30000),
    _leerTodoSupabase('mascotas', 'uid=neq.PETMI-OFICIAL&select=uid,nombre,dueno,email,whatsapp', 30000)
  ]);
  const msgs = lecturas[0], masc = lecturas[1];
  if (!msgs || !masc) return null;
  const porUid = {};
  masc.forEach(function (m) { porUid[String(m.uid || '').toUpperCase()] = m; });
  const grupos = {};
  msgs.forEach(function (r) {
    const texto = String(r.mensaje || '').trim();
    if (!texto) return;
    const g = grupos[texto] || (grupos[texto] = { texto: texto, copias: 0, primero: r.created_at, ultimo: r.created_at, personas: {}, sinCuenta: {} });
    g.copias++;
    if (r.created_at && (!g.primero || r.created_at < g.primero)) g.primero = r.created_at;
    if (r.created_at && (!g.ultimo || r.created_at > g.ultimo)) g.ultimo = r.created_at;
    const uid = String(r.uid_receptor || '').toUpperCase();
    const m = porUid[uid];
    const leyo = r.leido === true;
    if (m) {
      const email = String(m.email || '').trim().toLowerCase();
      const k = email || ('uid:' + uid);
      const p = g.personas[k] || (g.personas[k] = { email: email, dueno: m.dueno || '', whatsapp: m.whatsapp || '', mascotas: [], leyo: false });
      if (m.nombre && p.mascotas.indexOf(m.nombre) < 0) p.mascotas.push(m.nombre);
      if (leyo) p.leyo = true;
    } else {
      g.sinCuenta[uid] = g.sinCuenta[uid] || leyo;   // la mascota ya no existe (se borró la cuenta)
    }
  });
  return Object.keys(grupos).map(function (t) {
    const g = grupos[t];
    const ps = Object.keys(g.personas).map(function (k) { return g.personas[k]; });
    const sc = Object.keys(g.sinCuenta);
    g.id = require('crypto').createHash('sha1').update(t).digest('hex').slice(0, 12);
    g.destinatarios = ps.length + sc.length;
    g.leyeron = ps.filter(function (p) { return p.leyo; }).length + sc.filter(function (u) { return g.sinCuenta[u]; }).length;
    g.lista = ps;
    g.sinCuentaTotal = sc.length;
    g.sinCuentaLeyeron = sc.filter(function (u) { return g.sinCuenta[u]; }).length;
    return g;
  }).sort(function (a, b) { return String(b.ultimo).localeCompare(String(a.ultimo)); });
}

// ── Recordatorio de foto: lógica reutilizable (individual y en lote) ──
const _TOPE_RECORDATORIOS_FOTO = 3;           // máximo de recordatorios por mascota en toda su vida
const _HORAS_ENTRE_RECORDATORIOS_FOTO = 24;   // y como mucho uno cada 24 horas
const _HORAS_MUY_NUEVA = 2;                   // no se escribe a quien se registró hace menos de 2 horas (puede estar subiendo la foto)
const _LOTE_RECORDATORIOS_FOTO_DEFECTO = 4, _LOTE_RECORDATORIOS_FOTO_MAX = 6;

// ── Recordatorio de foto: UN solo correo por dueño ──────────────────────
// Si una persona tiene varias mascotas sin foto, recibe UN correo que las lista, con el botón (con su enlace firmado) de cada una.
const _FOTO_MAX_POR_CORREO = 8;
function _unirNombresFoto(nombres) {
  const n = nombres.map(function (x) { return x || 'tu mascota'; });
  return n.length <= 1 ? (n[0] || '') : n.slice(0, -1).join(', ') + ' y ' + n[n.length - 1];
}
function _textoLimiteRecordatorio(horas) { return 'Ya se le mandó un recordatorio hace ' + (horas < 1 ? 'menos de 1 hora' : Math.floor(horas) + ' h') + '. Espera 24 horas para volver a mandarle.'; }
function _linkRecordatorioFoto(uid, email, envioId) {
  const destino = 'https://app.revistapetmi.com/editar.html?uid=' + encodeURIComponent(uid) + '&t=' + _crearEnlaceFoto(uid, email);
  return _linkRastreado(envioId, 'recordatorio_foto', 'editar', destino).replace(/&/g, '&amp;');
}
// mascotas: [{uid, nombre, dueno}] (todas del mismo correo, sin foto). Solo aplica el límite de 24 h por mascota; el resto de reglas las revisa quien llama.
// Si se pide "principal" y esa mascota está en el límite, no se manda nada (se respeta el límite de la que se pidió).
async function _enviarRecordatorioFotoDueno(email, mascotas, principal) {
  const vistos = {}; mascotas = mascotas.filter(function (m) { if (vistos[m.uid]) return false; vistos[m.uid] = true; return true; });   // una mascota, un solo lugar en el correo
  const uids = mascotas.map(function (m) { return m.uid; });
  const limitadas = {};
  try {
    const rPrev = await fetch(SUPABASE_URL + '/rest/v1/email_envios?campana_id=eq.recordatorio_foto&estado=eq.enviado&uid=in.(' + uids.map(encodeURIComponent).join(',') + ')&select=uid,created_at&order=created_at.desc&limit=500', { headers: _headersSB() });
    const prev = await rPrev.json().catch(() => null);
    if (Array.isArray(prev)) prev.forEach(function (p) {
      const horas = (Date.now() - new Date(p.created_at).getTime()) / 3600000;
      if (horas < _HORAS_ENTRE_RECORDATORIOS_FOTO && limitadas[p.uid] === undefined) limitadas[p.uid] = horas;
    });
  } catch (e) { /* si no se puede revisar el historial, no se bloquea el envío */ }
  if (principal && limitadas[principal] !== undefined) return { ok: false, limite: true, enviadas: [], limitadas: limitadas, error: _textoLimiteRecordatorio(limitadas[principal]) };
  const libres = mascotas.filter(function (m) { return limitadas[m.uid] === undefined; });
  if (!libres.length) return { ok: false, limite: true, enviadas: [], limitadas: limitadas, error: _textoLimiteRecordatorio(Math.min.apply(null, Object.keys(limitadas).map(function (k) { return limitadas[k]; }))) };
  const paquete = libres.slice(0, _FOTO_MAX_POR_CORREO);
  const ids = paquete.map(function () { return crypto.randomUUID(); });   // un id por mascota: cada enlace se rastrea por separado
  const nombres = paquete.map(function (m) { return m.nombre || 'tu mascota'; });
  const dueno = paquete[0].dueno || 'Amigo PetMi';
  let asunto, html;
  if (paquete.length === 1) { asunto = '🐾 A ' + nombres[0] + ' le falta su foto en PetMi'; html = _htmlRecordatorioFoto(nombres[0], dueno, paquete[0].uid, ids[0], email); }
  else {
    asunto = paquete.length === 2 ? '🐾 A ' + nombres[0] + ' y ' + nombres[1] + ' les falta su foto en PetMi' : '🐾 A tus ' + paquete.length + ' mascotas les falta su foto en PetMi';
    html = _htmlRecordatorioFotoVarias(paquete.map(function (m, k) { return { nombre: nombres[k], link: _linkRecordatorioFoto(m.uid, email, ids[k]) }; }), dueno);
  }
  const base = function (m, k) { return { id: ids[k], campana_id: 'recordatorio_foto', tipo: 'recordatorio', email: email, uid: m.uid }; };
  const porWix = await _enviarHtmlPorWix(email, asunto, html, 'recordatorio foto');
  if (porWix.ok) {
    for (let k = 0; k < paquete.length; k++) await _registrarEnvioCorreo({ ...base(paquete[k], k), estado: 'enviado', canal: 'wix', wix_id: porWix.wixId });
    return { ok: true, via: 'wix', enviadas: paquete.map(function (m) { return m.uid; }), limitadas: limitadas, resto: libres.length - paquete.length };
  }
  // Respaldo: Apps Script. Su versión actual manda UN correo por mascota (no sabe agrupar varias), así que se le pide una por una y se
  // anota como enviada SOLO la que de verdad salió (antes se anotaban todas aunque saliera una sola). Si la primera falla no se insiste con
  // las demás: la causa es la misma y así tampoco se alarga la espera del servidor.
  const salieron = [], falladas = []; let errGas = '';
  for (let k = 0; k < paquete.length; k++) {
    if (errGas) { falladas.push(paquete[k].uid); await _registrarEnvioCorreo({ ...base(paquete[k], k), estado: 'error', error: (porWix.error + ' · ' + errGas).substring(0, 200) }); continue; }
    const gas = await _llamarAppsScript({ action: 'recordatorioFoto', uid: paquete[k].uid, t: _crearEnlaceFoto(paquete[k].uid, email) }, 8000);
    if (gas.ok) { salieron.push(paquete[k].uid); await _registrarEnvioCorreo({ ...base(paquete[k], k), estado: 'enviado', canal: 'apps-script' }); }   // el correo de respaldo lleva el link normal: sus clics no se pueden medir
    else { errGas = gas.error; falladas.push(paquete[k].uid); await _registrarEnvioCorreo({ ...base(paquete[k], k), estado: 'error', error: (porWix.error + ' · ' + gas.error).substring(0, 200) }); }
  }
  if (salieron.length) return { ok: true, via: 'apps-script', enviadas: salieron, falladas: falladas, limitadas: limitadas, resto: libres.length - paquete.length };
  return { ok: false, enviadas: [], limitadas: limitadas, error: 'No se pudo enviar. ' + porWix.error + ' · ' + errGas };
}

// Las OTRAS mascotas del mismo dueño que también están sin foto y se les puede mandar ahora (no angelito, no recién registrada, menos de 3 recordatorios).
async function _hermanasSinFoto(email, uidExcluir) {
  try {
    const patron = String(email).toLowerCase().replace(/[\\%_]/g, '\\$&');
    const r = await fetch(SUPABASE_URL + '/rest/v1/mascotas?email=ilike.' + encodeURIComponent(patron) + '&uid=neq.' + encodeURIComponent(uidExcluir) + '&select=uid,nombre,dueno,email,foto,angelito,created_at&limit=30', { headers: _headersSB() });
    const filas = r.ok ? await r.json().catch(() => []) : [];
    const cand = (Array.isArray(filas) ? filas : []).filter(function (x) {
      if (String(x.uid) === String(uidExcluir)) return false;   // nunca se repite la mascota que ya se pidió (aunque la consulta la devolviera)
      if (String(x.email || '').trim().toLowerCase() !== String(email).trim().toLowerCase()) return false;   // PRIVACIDAD: solo mascotas de ESTE correo, aunque la consulta devolviera otras: el nombre de una mascota ajena nunca debe llegar al correo de otra persona
      const angel = x.angelito === true || String(x.angelito).toLowerCase() === 'true';
      const sinFoto = !(x.foto && String(x.foto).indexOf('http') === 0);
      const horasVida = (Date.now() - new Date(x.created_at).getTime()) / 3600000;
      return sinFoto && !angel && !(horasVida < _HORAS_MUY_NUEVA);
    });
    if (!cand.length) return [];
    const rE = await fetch(SUPABASE_URL + '/rest/v1/email_envios?campana_id=eq.recordatorio_foto&estado=eq.enviado&uid=in.(' + cand.map(function (x) { return encodeURIComponent(x.uid); }).join(',') + ')&select=uid&limit=500', { headers: _headersSB() });
    const envios = rE.ok ? ((await rE.json().catch(() => [])) || []) : [];
    const cuenta = {}; envios.forEach(function (e) { cuenta[e.uid] = (cuenta[e.uid] || 0) + 1; });
    return cand.filter(function (x) { return (cuenta[x.uid] || 0) < _TOPE_RECORDATORIOS_FOTO; }).map(function (x) { return { uid: x.uid, nombre: x.nombre || '', dueno: x.dueno || '' }; });
  } catch (e) { return []; }
}

async function _enviarRecordatorioFotoUid(uid) {
  const rM = await fetch(SUPABASE_URL + '/rest/v1/mascotas?uid=eq.' + encodeURIComponent(uid) + '&select=nombre,dueno,email,foto&limit=1', { headers: _headersSB() });
  const filasM = await rM.json().catch(() => null);
  const m = Array.isArray(filasM) && filasM[0];
  if (!m) return { ok: false, error: 'No se encontró la mascota.' };
  const email = String(m.email || '').trim();
  if (!email) return { ok: false, error: 'Esta mascota no tiene correo guardado.' };
  if (m.foto && String(m.foto).indexOf('http') === 0) return { ok: false, error: 'Esta mascota ya tiene foto — no hace falta recordárselo.' };
  // Si esa persona tiene más mascotas sin foto, van en el MISMO correo.
  const hermanas = await _hermanasSinFoto(email, uid);
  const r = await _enviarRecordatorioFotoDueno(email, [{ uid: uid, nombre: m.nombre || 'tu mascota', dueno: m.dueno || 'Amigo PetMi' }].concat(hermanas), uid);
  if (r.ok) return { ok: true, email: email, via: r.via, mascotas: r.enviadas.length };
  if (r.limite) return { ok: false, limite: true, error: r.error };
  return { ok: false, error: r.error };
}

// Mascotas sin foto y por qué se les puede (o no) mandar el recordatorio en lote.
async function _estadoSinFotoMK() {
  const lecturas = await Promise.all([
    _leerTodoSupabase('mascotas', 'uid=neq.PETMI-OFICIAL&select=uid,nombre,dueno,email,foto,angelito,created_at&order=created_at.desc', 30000),
    _leerTodoSupabase('email_envios', 'campana_id=eq.recordatorio_foto&estado=eq.enviado&select=uid,created_at', 30000),
    _leerTodoSupabase('email_bajas', 'select=email', 30000)
  ]);
  const masc = lecturas[0]; if (!masc) return null;
  const envios = lecturas[1] || [], bajas = lecturas[2] || [];
  const ahora = Date.now();
  const porUid = {};
  envios.forEach(function (e) { const k = String(e.uid || '').toLowerCase(); (porUid[k] = porUid[k] || []).push(new Date(e.created_at).getTime()); });
  const bajasSet = new Set(bajas.map(function (b) { return String(b.email || '').trim().toLowerCase(); }));
  const conteo = { listo: 0, sin_correo: 0, baja: 0, tope: 0, reciente: 0, muy_nueva: 0 };
  const lista = [];
  masc.forEach(function (m) {
    const sinFoto = !/^https?:\/\//i.test(String(m.foto || '').trim());
    const angel = m.angelito === true || String(m.angelito).toLowerCase() === 'true';
    if (!sinFoto || angel) return;
    const email = String(m.email || '').trim();
    const env = (porUid[String(m.uid || '').toLowerCase()] || []).sort(function (a, b) { return b - a; });
    const horasUlt = env.length ? (ahora - env[0]) / 3600000 : null;
    const horasVida = m.created_at ? (ahora - new Date(m.created_at).getTime()) / 3600000 : 9999;
    let estado = 'listo';
    if (!email) estado = 'sin_correo';
    else if (bajasSet.has(email.toLowerCase())) estado = 'baja';
    else if (env.length >= _TOPE_RECORDATORIOS_FOTO) estado = 'tope';
    else if (horasUlt !== null && horasUlt < _HORAS_ENTRE_RECORDATORIOS_FOTO) estado = 'reciente';
    else if (horasVida < _HORAS_MUY_NUEVA) estado = 'muy_nueva';
    conteo[estado]++;
    lista.push({ uid: m.uid, nombre: m.nombre || '', dueno: m.dueno || '', email: email, entro: m.created_at, enviados: env.length, ultimo: env.length ? new Date(env[0]).toISOString() : null, estado: estado });
  });
  // primero las que se pueden mandar, luego el resto (cada grupo, de más reciente a más antigua)
  lista.sort(function (a, b) { return (a.estado === 'listo' ? 0 : 1) - (b.estado === 'listo' ? 0 : 1) || String(b.entro).localeCompare(String(a.entro)); });
  return { lista: lista, conteo: conteo };
}

// ── Carritos abandonados de la tienda ──────────────────────────────────
const _CARRITO_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const _PEDIDO_PAGADO_ESTADOS = ['pagado', 'confirmado', 'en_camino', 'entregado'];
function _telefonoGT(v) { const d = String(v || '').replace(/\D/g, ''); return d.length === 8 ? '502' + d : (d.length === 11 && d.indexOf('502') === 0 ? d : ''); }
function _firmaItemsCarrito(items) { return (Array.isArray(items) ? items : []).map(function (i) { return String(i.producto_id) + 'x' + String(i.cantidad); }).sort().join(','); }
function _headersSB(extra) { return Object.assign({ 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }, extra || {}); }

// ── Organizadores: negocios, veterinarias y quien organiza eventos. Publican SIN tener una mascota registrada ──
// Se identifican con su correo (verificado con un código) y una sesión firmada por el servidor. Sus datos de contacto
// (nombre y teléfono) son privados: solo salen en las acciones de administración.
const _ORG_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function _telGT8(v) { const d = String(v || '').replace(/\D/g, ''); const x = (d.length === 11 && d.indexOf('502') === 0) ? d.slice(3) : d; return x.length === 8 ? x : ''; }
function _textoLimpio(v, max) { return String(v || '').replace(/\s+/g, ' ').trim().slice(0, max); }
function _secretoOrganizador() { return require('crypto').createHash('sha256').update('petmi-organizador-v1|' + SUPABASE_SERVICE_KEY).digest(); }
function _firmaOrg(cuerpo) { return require('crypto').createHmac('sha256', _secretoOrganizador()).update('org|' + cuerpo).digest('base64url'); }
function _crearTokenOrganizador(uid, email, dias) {
  const exp = Math.floor(Date.now() / 1000) + (dias || 30) * 86400;
  const cuerpo = Buffer.from(JSON.stringify({ u: uid, e: email, x: exp })).toString('base64url');
  return { token: cuerpo + '.' + _firmaOrg(cuerpo), exp: exp };
}
function _leerTokenOrganizador(token) {
  try {
    const partes = String(token || '').split('.'); if (partes.length !== 2 || !partes[0] || !partes[1]) return null;
    const a = Buffer.from(partes[1]), b = Buffer.from(_firmaOrg(partes[0]));
    if (a.length !== b.length || !require('crypto').timingSafeEqual(a, b)) return null;
    const p = JSON.parse(Buffer.from(partes[0], 'base64url').toString('utf8'));
    if (!p || !p.u || !p.e || !p.x || p.x < Math.floor(Date.now() / 1000)) return null;
    return p;
  } catch (e) { return null; }
}
// La firma sola no basta: el organizador debe seguir existiendo, estar verificado y no estar bloqueado.
async function _organizadorDeToken(token) {
  const p = _leerTokenOrganizador(token); if (!p) return null;
  try {
    const r = await fetch(SUPABASE_URL + '/rest/v1/organizadores?uid=eq.' + encodeURIComponent(p.u) + '&select=uid,email,nombre,telefono,organizacion,verificado_at,bloqueado&limit=1', { headers: _headersSB() });
    if (!r.ok) return null;
    const o = ((await r.json().catch(() => [])) || [])[0];
    if (!o || !o.verificado_at || o.bloqueado || String(o.email).toLowerCase() !== String(p.e).toLowerCase()) return null;
    return o;
  } catch (e) { return null; }
}
// ¿Quién envía un lugar o un evento? Un organizador con sesión válida, o el dueño de una mascota (su correo está en la base). Si no, no se acepta.
async function _quienEnvia(b) {
  if (b.organizador_token) { const o = await _organizadorDeToken(b.organizador_token); return o ? { ok: true, email: o.email, uid: o.uid } : { ok: false, error: 'organizador_no_valido' }; }
  const mail = String(b.email || '').trim().toLowerCase().slice(0, 120);
  if (!_ORG_EMAIL_RE.test(mail)) return { ok: false, error: 'registro_requerido' };
  try {
    const r = await fetch(SUPABASE_URL + '/rest/v1/mascotas?email=ilike.' + encodeURIComponent(mail.replace(/[\\%_]/g, '\\$&')) + '&select=uid&limit=1', { headers: _headersSB() });
    const rows = r.ok ? await r.json().catch(() => []) : [];
    if (Array.isArray(rows) && rows.length) return { ok: true, email: mail, uid: null };
  } catch (e) {}
  return { ok: false, error: 'registro_requerido' };
}
async function _enviarCodigoOrganizador(email, nombre) {
  const code = String(require('crypto').randomInt(100000, 1000000));
  await fetch(SUPABASE_URL + '/rest/v1/otp_codes', { method: 'POST', headers: _headersSB({ 'Prefer': 'return=minimal' }), body: JSON.stringify({ email: email, code: code, expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(), used: false }) });
  return _enviarCodigoOTPPorCorreo(email, code, nombre || '', 'organizador');
}
// Solo para las listas del Admin: agrega a cada fila los datos de contacto del organizador (si lo hay).
async function _adjuntarOrganizadores(filas, fnUid, fnEmail) {
  try {
    if (!Array.isArray(filas) || !filas.length) return filas;
    const r = await fetch(SUPABASE_URL + '/rest/v1/organizadores?select=uid,email,nombre,telefono,organizacion,bloqueado&limit=3000', { headers: _headersSB() });
    if (!r.ok) return filas;
    const orgs = (await r.json().catch(() => [])) || [], porUid = {}, porEmail = {};
    orgs.forEach(function (o) { porUid[o.uid] = o; if (o.email) porEmail[String(o.email).toLowerCase()] = o; });
    filas.forEach(function (f) {
      const o = (fnUid && porUid[fnUid(f)]) || (fnEmail && porEmail[String(fnEmail(f) || '').toLowerCase()]);
      if (o) f.organizador = { uid: o.uid, nombre: o.nombre, telefono: o.telefono, email: o.email, organizacion: o.organizacion, bloqueado: !!o.bloqueado };
    });
  } catch (e) {}
  return filas;
}

function _normTextoMK(s) {
  return String(s == null ? '' : s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}
function _nombrePropioMK(s) {
  const t = String(s || '').trim().split(/\s+/)[0] || '';
  return t ? t.charAt(0).toUpperCase() + t.slice(1).toLowerCase() : '';
}
function _unirNombresMK(arr) {
  const u = []; arr.forEach(function (n) { if (n && u.indexOf(n) < 0) u.push(n); });
  if (u.length <= 1) return u[0] || '';
  return u.slice(0, -1).join(', ') + ' y ' + u[u.length - 1];
}

// Reemplaza {nombre} (primer nombre del dueño) y {mascota} (las mascotas de esa audiencia).
// Reemplaza {nombre} (primer nombre del dueño) y {mascota} (las mascotas de esa audiencia). Para los correos de cumpleaños también:
// {celebracion} (cumpleaños | aniversario), {felicitacion} (Feliz cumpleaños | Feliz aniversario | Felicidades) y {edad} (3 años | un año más).
function _tokensMK(texto, dest, html) {
  const nombre = _nombrePropioMK(dest.dueno) || 'Amigo PetMi';
  const mascota = _unirNombresMK((dest.pets || []).map(function (p) { return p.nombre; })) || 'tu mascota';
  const esc = html ? _escHtmlCorreo : function (x) { return x; };
  const cel = _celebracionMK(dest);
  return esc(String(texto || '')).replace(/\{nombre\}/gi, esc(nombre)).replace(/\{mascota\}/gi, esc(mascota))
    .replace(/\{celebraci[oó]n\}/gi, esc(cel.palabra)).replace(/\{felicitaci[oó]n\}/gi, esc(cel.felicitacion)).replace(/\{edad\}/gi, esc(cel.edad));
}

// ── Cumpleaños y aniversario (igual que el correo de Apps Script de antes): una mascota es de ANIVERSARIO si su fecha es de tipo
// "llegada" (o "casa"); en cualquier otro caso es de CUMPLEAÑOS. Si en una misma casa hay de las dos, se dice "cumpleaños y aniversario".
function _esAniversarioMK(p) { return /^(llegada|casa)$/i.test(String((p && p.tipo_fecha) || '').trim()); }
// Años que cumple en su PRÓXIMA celebración: este año si el mes todavía no ha pasado; si ya pasó, el año que viene. 0 = no se sabe.
function _anosQueCumpleMK(fecha) {
  const m = String(fecha || '').match(/^(\d{4})-(\d{2})-\d{2}/); if (!m) return 0;
  const hoy = new Date(); let anio = hoy.getFullYear(); if (parseInt(m[2], 10) < hoy.getMonth() + 1) anio++;
  const n = anio - parseInt(m[1], 10); return n > 0 && n < 60 ? n : 0;
}
function _celebracionMK(dest) {
  const pets = (dest && dest.pets) || [];
  const aniv = pets.filter(_esAniversarioMK).length, cumple = pets.length - aniv;
  let palabra = 'cumpleaños', felicitacion = 'Feliz cumpleaños';
  if (aniv && cumple) { palabra = 'cumpleaños y aniversario'; felicitacion = 'Felicidades'; }
  else if (aniv) { palabra = 'aniversario'; felicitacion = 'Feliz aniversario'; }
  let edad = 'un año más';
  if (pets.length === 1) { const n = _anosQueCumpleMK(pets[0].fecha); if (n) edad = n + (n === 1 ? ' año' : ' años'); }
  return { palabra: palabra, felicitacion: felicitacion, edad: edad, soloAniversario: aniv > 0 && !cumple };
}
// La foto (o las fotos, máximo 3) de las mascotas en un círculo con una insignia: 🎂 si es cumpleaños, 🎉 si es aniversario. Sin foto: un emoji grande.
function _bloqueFotosMascotasMK(dest) {
  const e = _escHtmlCorreo;
  const conFoto = ((dest && dest.pets) || []).filter(function (p) { return p && /^https:\/\//i.test(String(p.foto || '').trim()); }).slice(0, 3);
  if (!conFoto.length) return '<div style="text-align:center;font-size:64px;line-height:1.2;margin:0 0 10px">' + (_celebracionMK(dest).soloAniversario ? '&#x1F389;' : '&#x1F382;') + ' &#x1F43E;</div>';
  return '<div style="text-align:center;margin:0 0 16px">' + conFoto.map(function (p) {
    return '<div style="display:inline-block;position:relative;margin:22px 8px 0;vertical-align:top"><img src="' + e(String(p.foto).trim()) + '" alt="' + e(p.nombre || 'Tu mascota') + '" width="110" height="110" style="width:110px;height:110px;border-radius:50%;object-fit:cover;border:3px solid #00B4B4;display:block">'
      + '<div style="position:absolute;top:-22px;left:50%;margin-left:-23px;width:46px;height:46px;border-radius:50%;background:#F5C842;border:3px solid #fff;text-align:center;line-height:46px;font-size:24px">' + (_esAniversarioMK(p) ? '&#x1F389;' : '&#x1F382;') + '</div></div>';
  }).join('') + '</div>';
}
// Datos de ejemplo para la vista previa y la prueba ("dos" = como siempre; "cumple" y "aniversario" = una sola mascota con foto).
const _FOTO_EJEMPLO_MK = 'https://app.revistapetmi.com/icon-192.png';
function _ejemploMK(clave) {
  const y = new Date().getFullYear(), f = function (anios, nombre, tipo) { return { nombre: nombre, foto: _FOTO_EJEMPLO_MK, tipo_fecha: tipo, fecha: (y - anios) + '-12-15' }; };
  if (clave === 'cumple') return { dueno: 'Ana López', pets: [f(3, 'Luna', 'nacimiento')] };
  if (clave === 'aniversario') return { dueno: 'Ana López', pets: [f(2, 'Luna', 'llegada')] };
  return { dueno: 'Ana López', pets: [f(4, 'Rocky', 'nacimiento'), f(3, 'Luna', 'nacimiento')] };
}

function _cuerpoAHtmlMK(cuerpo, dest) {
  return String(cuerpo || '').replace(/\r/g, '').split(/\n{2,}/).map(function (par) {
    par = par.trim();
    if (!par) return '';
    // Un párrafo que empieza con ">" sale en un RECUADRO dorado (como el "regalo especial del patrocinador" del correo de cumpleaños).
    const recuadro = /^>/.test(par);
    if (recuadro) { par = par.split('\n').map(function (l) { return l.replace(/^\s*>\s?/, ''); }).join('\n').trim(); if (!par) return ''; }
    const h = _tokensMK(par, dest, true).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/\n/g, '<br>');
    return recuadro
      ? '<div style="background:#FFF8E0;border:2px solid #F5C842;border-radius:14px;padding:16px 20px;margin:0 0 14px;text-align:center;color:#1a1a2e;line-height:1.6;font-size:15px">' + h + '</div>'
      : '<p style="color:#444;line-height:1.7;font-size:15px;margin:0 0 14px">' + h + '</p>';
  }).join('');
}

// El correo completo. ctx.envioId = correo real (links con seguimiento y baja personal);
// ctx.vista = solo para ver en pantalla; sin ninguno de los dos = correo de prueba.
// ── Newsletter: "Temas de la semana" (hasta 6 temas por correo; cada uno con título, texto corto, imagen y enlace) ──
const _TEMAS_MAX_MK = 6;
// lenient = true (vista previa): no da errores, solo omite lo que no sirve (enlace de otro sitio, imagen sin https) para que la persona vea qué le falta.
function _normTemasMK(arr, lenient) {
  if (arr == null) return { temas: [] };
  if (!Array.isArray(arr)) return lenient ? { temas: [] } : { error: 'Los temas de la semana no tienen el formato correcto.' };
  const t = function (v, max) { return String(v == null ? '' : v).replace(/\r/g, '').trim().slice(0, max); };
  const out = [];
  for (let i = 0; i < arr.length; i++) {
    const x = arr[i] || {};
    const it = { titulo: t(x.titulo, 90), texto: t(x.texto, 400), imagen_url: t(x.imagen_url, 500), boton_texto: t(x.boton_texto, 40), boton_url: t(x.boton_url, 500) };
    if (!it.titulo && !it.texto && !it.imagen_url && !it.boton_url) continue;      // fila vacía: se ignora
    const n = out.length + 1;
    if (!it.titulo && !lenient) return { error: 'Tema ' + n + ': escribe el título.' };
    if (it.imagen_url && !/^https:\/\//i.test(it.imagen_url)) { if (lenient) it.imagen_url = ''; else return { error: 'Tema ' + n + ': la imagen debe ser un enlace que empiece con https.' }; }
    if (it.boton_url && !_destinoCorreoPermitido(it.boton_url)) { if (lenient) it.boton_url = ''; else return { error: 'Tema ' + n + ': el enlace solo puede llevar a páginas de PetMi (app.revistapetmi.com o revistapetmi.com).' }; }
    if (it.boton_url && !it.boton_texto) it.boton_texto = 'Leer más';
    if (!it.boton_url) it.boton_texto = '';
    out.push(it);
  }
  if (out.length > _TEMAS_MAX_MK) { if (lenient) out.length = _TEMAS_MAX_MK; else return { error: 'Máximo ' + _TEMAS_MAX_MK + ' temas por correo.' }; }
  return { temas: out };
}
function _temasHtmlMK(c, dest, ctx) {
  // Las filas vacías (por ejemplo el "Tema X opcional" sin llenar) no salen en el correo.
  const lista = (Array.isArray(c.temas) ? c.temas : []).filter(function (x) { x = x || {}; return !!(String(x.titulo || '').trim() || String(x.texto || '').trim() || String(x.imagen_url || '').trim() || String(x.boton_url || '').trim()); }).slice(0, _TEMAS_MAX_MK);
  if (!lista.length) return '';
  ctx = ctx || {};
  const e = _escHtmlCorreo, slug = c.slug || 'mk';
  const bloques = lista.map(function (x, i) {
    const id = 'tema' + (i + 1);
    const href = (x.boton_url && _destinoCorreoPermitido(x.boton_url)) ? (ctx.envioId ? _linkRastreado(ctx.envioId, slug, id, x.boton_url) : _agregarUtmCorreo(x.boton_url, slug, id)) : '';
    const img = (x.imagen_url && /^https:\/\//i.test(x.imagen_url)) ? '<img src="' + e(x.imagen_url) + '" alt="' + _tokensMK(x.titulo || '', dest, true) + '" style="width:100%;height:auto;border-radius:12px;display:block;margin:0 0 10px">' : '';
    const imgConLink = (img && href) ? '<a href="' + e(href) + '" style="text-decoration:none">' + img + '</a>' : img;
    const texto = x.texto ? '<p style="margin:0 0 8px;color:#444;line-height:1.6;font-size:14.5px">' + _tokensMK(x.texto, dest, true).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/\n/g, '<br>') + '</p>' : '';
    const enlace = href ? '<a href="' + e(href) + '" style="color:#00838F;font-weight:800;font-size:14px;text-decoration:none">' + e(x.boton_texto || 'Leer más') + ' &rarr;</a>' : '';
    return '<div style="margin:0 0 22px;' + (i ? 'padding-top:18px;border-top:1px solid #eee' : '') + '">' + imgConLink
      + '<div style="font-size:18px;font-weight:900;color:#1a1a2e;line-height:1.3;margin:0 0 6px">' + _tokensMK(x.titulo || '', dest, true) + '</div>' + texto + enlace + '</div>';
  }).join('');
  return '<div style="margin:24px 0 4px;padding-top:18px;border-top:2px solid #E3F6F6"><div style="font-size:12px;font-weight:900;letter-spacing:1.4px;color:#00A3A3;text-transform:uppercase;margin:0 0 16px">&#x1F4F0; Temas de la semana</div>' + bloques + '</div>';
}

function _htmlCampanaMK(c, dest, ctx) {
  ctx = ctx || {};
  const e = _escHtmlCorreo;
  const slug = c.slug || 'mk';
  let boton = '';
  if (c.boton_texto && c.boton_url && _destinoCorreoPermitido(c.boton_url)) {
    const href = ctx.envioId ? _linkRastreado(ctx.envioId, slug, 'boton', c.boton_url) : _agregarUtmCorreo(c.boton_url, slug, 'boton');
    boton = '<div style="text-align:center;margin:22px 0 6px"><a href="' + e(href) + '" style="background:#00B4B4;color:#fff;padding:14px 32px;border-radius:24px;text-decoration:none;font-weight:900;font-size:15px;display:inline-block">' + e(c.boton_texto) + '</a></div>';
  }
  const imagen = c.imagen_url && /^https?:\/\//i.test(c.imagen_url)
    ? '<img src="' + e(c.imagen_url) + '" alt="" style="width:100%;height:auto;border-radius:12px;display:block;margin:0 0 18px">' : '';
  const titulo = c.titulo ? '<h2 style="color:#1a1a2e;margin:0 0 14px;text-align:center;font-size:21px;line-height:1.3">' + _tokensMK(c.titulo, dest, true) + '</h2>' : '';
  const fotos = c.foto_mascota === true ? _bloqueFotosMascotasMK(dest) : '';
  // Cierre del newsletter: solo en correos que llevan temas de la semana.
  const temasHtml = _temasHtmlMK(c, dest, ctx);
  const cierre = temasHtml ? '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 0;width:100%"><tr><td align="center" valign="middle" bgcolor="#00B5B4" height="160" style="background:#00B5B4;border-radius:24px;padding:24px;height:160px;text-align:center;font-family:Arial,Helvetica,sans-serif">'
    + '<div class="pm-cierre-t" style="margin:0;color:#ffffff;font-size:34px;line-height:1.2;font-weight:bold;font-family:Arial,Helvetica,sans-serif;text-align:center">&iexcl;Nos leemos la pr&oacute;xima semana!</div>'
    + '<div class="pm-cierre-s" style="margin:20px 0 0;color:#ffffff;font-size:28px;line-height:1.25;font-weight:normal;font-family:Arial,Helvetica,sans-serif;text-align:center">Porque tener mascota hace&nbsp;bien.&nbsp;&#10084;&#65039;</div>'
    + '</td></tr></table>' : '';
  const baja = ctx.envioId ? 'https://app.revistapetmi.com/baja.html?e=' + ctx.envioId : (ctx.vista ? '#' : 'https://app.revistapetmi.com/baja.html');
  return '<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>@media only screen and (max-width:480px){.pm-cierre-t{font-size:24px !important}.pm-cierre-s{font-size:19px !important;margin-top:14px !important}}</style></head><body style="margin:0;padding:12px;background:#f4f4f2">'
    + '<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto">'
    + '<div style="background:#00B4B4;padding:24px;text-align:center;border-radius:12px 12px 0 0"><div style="display:inline-block;background:#fff;border-radius:12px;padding:8px 18px"><img src="https://app.revistapetmi.com/logopetmi.png" alt="PetMi" style="height:36px;width:auto;display:block"></div></div>'
    + '<div style="background:#fff;padding:26px 24px;border:1px solid #eee">' + fotos + imagen + titulo + _cuerpoAHtmlMK(c.cuerpo, dest) + temasHtml + boton + cierre + '</div>'
    + '<div style="background:#F5C842;padding:14px;text-align:center;border-radius:0 0 12px 12px"><p style="margin:0 0 6px;font-size:12px;color:#555">PetMi Guatemala · app.revistapetmi.com</p>'
    + '<p style="margin:0;font-size:11px;color:#7a6200">¿Ya no quieres recibir estos correos? <a href="' + e(baja) + '" style="color:#7a6200">Date de baja aquí</a></p></div>'
    + '</div></body></html>';
}

function _validarCampanaMK(b) {
  const t = function (v, max) { return String(v == null ? '' : v).trim().slice(0, max); };
  const d = {
    nombre: t(b.nombre, 100), asunto: t(b.asunto, 150), titulo: t(b.titulo, 120) || null,
    cuerpo: String(b.cuerpo || '').replace(/\r/g, '').trim().slice(0, 5000),
    imagen_url: t(b.imagen_url, 500) || null, boton_texto: t(b.boton_texto, 40) || null, boton_url: t(b.boton_url, 500) || null,
    audiencia: t(b.audiencia || 'todos', 30), audiencia_param: t(b.audiencia_param, 60) || null,
    respetar_ofertas: b.respetar_ofertas !== false, semana: t(b.semana, 10) || null
  };
  if (d.nombre.length < 3) return { error: 'Ponle un nombre interno al correo (mínimo 3 letras).' };
  if (d.asunto.length < 3) return { error: 'Escribe el asunto del correo.' };
  if (d.cuerpo.length < 10) return { error: 'Escribe el texto del correo (mínimo 10 letras).' };
  if (_AUDIENCIAS_MK.indexOf(d.audiencia) < 0) return { error: 'Audiencia inválida.' };
  if (d.audiencia === 'zona' && !d.audiencia_param) return { error: 'Elige la zona.' };
  if (d.audiencia === 'raza' && _normTextoMK(d.audiencia_param).length < 2) return { error: 'Escribe la raza (mínimo 2 letras).' };
  if (d.audiencia === 'cumple') {
    const m = parseInt(d.audiencia_param, 10);
    if (!(m >= 1 && m <= 12)) return { error: 'Elige el mes del cumpleaños.' };
    d.audiencia_param = String(m);
  }
  if (d.audiencia !== 'zona' && d.audiencia !== 'cumple' && d.audiencia !== 'raza') d.audiencia_param = null;
  if (d.imagen_url && !/^https?:\/\//i.test(d.imagen_url)) return { error: 'La imagen debe ser un enlace que empiece con http.' };
  if (!!d.boton_texto !== !!d.boton_url) return { error: 'El botón necesita texto Y enlace (o deja los dos vacíos).' };
  if (d.boton_url && !_destinoCorreoPermitido(d.boton_url)) return { error: 'El botón solo puede llevar a páginas de PetMi (app.revistapetmi.com o revistapetmi.com).' };
  if (d.semana && (!/^\d{4}-\d{2}-\d{2}$/.test(d.semana) || isNaN(new Date(d.semana + 'T00:00:00Z').getTime()))) return { error: 'Fecha de semana inválida.' };
  if (b.foto_mascota === true || b.foto_mascota === 'true') d.foto_mascota = true;
  else if ((b.foto_mascota === false || b.foto_mascota === 'false') && b.id) d.foto_mascota = false;
  if (b.temas !== undefined) {      // temas de la semana: solo se guardan si vienen; al editar, una lista vacía los borra
    const nt = _normTemasMK(b.temas); if (nt.error) return { error: nt.error };
    if (nt.temas.length) d.temas = nt.temas; else if (b.id) d.temas = [];
  }
  return { datos: d };
}

// Todas las familias (un correo = una familia) con sus mascotas. Sin angelitos ni correos inválidos.
async function _familiasMK() {
  const filas = await _leerTodoSupabase('mascotas', 'uid=neq.PETMI-OFICIAL&select=uid,nombre,dueno,email,especie,raza,zona,fecha,tipo_fecha,foto,angelito,adoptado,premium,ultima_actividad,created_at,ofertas&order=created_at.asc', 20000);
  if (!filas) return null;
  const fam = {};
  filas.forEach(function (m) {
    if (m.angelito) return;
    const email = String(m.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return;
    const f = fam[email] || (fam[email] = { email: email, dueno: '', pets: [], sin_ofertas: false });
    if (!f.dueno && m.dueno) f.dueno = String(m.dueno).trim();
    if (m.ofertas === false) f.sin_ofertas = true;   // dijo que NO a recibir ofertas (si el dato no existe, no se cuenta)
    f.pets.push(m);
  });
  return Object.keys(fam).map(function (k) { return fam[k]; });
}

// De una familia, las mascotas que cumplen la audiencia elegida (vacío = la familia no entra).
function _petsDeAudienciaMK(f, aud, param) {
  const hoy = Date.now();
  if (aud === 'todos') return f.pets;
  if (aud === 'nunca_volvieron') return f.pets.every(function (p) { return !p.ultima_actividad; }) ? f.pets : [];
  if (aud === 'inactivos_30') {
    const ult = Math.max.apply(null, f.pets.map(function (p) { return p.ultima_actividad ? new Date(p.ultima_actividad).getTime() : 0; }));
    return (!ult || hoy - ult > 30 * 86400000) ? f.pets : [];
  }
  if (aud === 'perros') return f.pets.filter(function (p) { return /^perr/.test(_normTextoMK(p.especie)); });
  if (aud === 'gatos') return f.pets.filter(function (p) { return /^gat/.test(_normTextoMK(p.especie)); });
  if (aud === 'zona') { const z = _normTextoMK(param); return z ? f.pets.filter(function (p) { return _normTextoMK(p.zona) === z; }) : []; }
  // La raza la escribe cada persona ("Labrador", "labrador retriever"...): se busca por PARTE del nombre,
  // sin importar mayúsculas ni tildes. Un término vacío no coincide con nadie (nunca "todas las razas").
  if (aud === 'raza') {
    const r = _normTextoMK(param);
    return r ? f.pets.filter(function (p) { return _normTextoMK(p.raza).indexOf(r) >= 0; }) : [];
  }
  if (aud === 'cumple') {
    const mes = parseInt(param, 10);
    return f.pets.filter(function (p) { const m = String(p.fecha || '').match(/^\d{4}-(\d{2})-\d{2}/); return m && parseInt(m[1], 10) === mes; });
  }
  if (aud === 'adoptados') return f.pets.filter(function (p) { return p.adoptado === true; });
  if (aud === 'premium') return f.pets.filter(function (p) { return p.premium === true; });
  if (aud === 'sin_foto') return f.pets.filter(function (p) { return !String(p.foto || '').trim(); });
  return [];
}

async function _bajasMK() {
  const filas = await _leerTodoSupabase('email_bajas', 'select=email', 50000);
  return filas ? new Set(filas.map(function (r) { return String(r.email || '').toLowerCase(); })) : null;
}
async function _enviosCampanaMK(slug) {
  const filas = await _leerTodoSupabase('email_envios', 'campana_id=eq.' + encodeURIComponent(slug) + '&select=email,estado&order=created_at.asc', 50000);
  if (!filas) return null;
  const enviados = new Set(), fallos = new Map();
  filas.forEach(function (r) {
    const em = String(r.email || '').toLowerCase();
    if (r.estado === 'enviado') enviados.add(em); else fallos.set(em, (fallos.get(em) || 0) + 1);
  });
  return { enviados: enviados, fallos: fallos };
}

// Cuántas personas son y cuántas quedan por enviar, con el desglose de a quién se quita y por qué.
async function _calcularAudienciaMK(camp) {
  const familias = await _familiasMK();
  if (!familias) return { error: 'No se pudo leer la lista de mascotas.' };
  const bajas = await _bajasMK();
  if (!bajas) return { error: 'FALTA_SQL' };
  const envios = camp.slug ? await _enviosCampanaMK(camp.slug) : { enviados: new Set(), fallos: new Map() };
  if (!envios) return { error: 'FALTA_SQL' };
  let resto = [];
  familias.forEach(function (f) {
    const pets = _petsDeAudienciaMK(f, camp.audiencia, camp.audiencia_param);
    if (pets.length) resto.push({ email: f.email, dueno: f.dueno, pets: pets, uid: pets[0].uid, sin_ofertas: f.sin_ofertas });
  });
  const out = { total: resto.length, bajas: 0, sin_ofertas: 0, ya_recibieron: 0, fallidos: 0 };
  resto = resto.filter(function (r) { if (bajas.has(r.email)) { out.bajas++; return false; } return true; });
  if (camp.respetar_ofertas !== false) resto = resto.filter(function (r) { if (r.sin_ofertas) { out.sin_ofertas++; return false; } return true; });
  resto = resto.filter(function (r) { if (envios.enviados.has(r.email)) { out.ya_recibieron++; return false; } return true; });
  // Un correo que falló se reintenta una vez; si vuelve a fallar se deja de intentar (evita ciclos infinitos).
  resto = resto.filter(function (r) { if ((envios.fallos.get(r.email) || 0) >= 2) { out.fallidos++; return false; } return true; });
  out.pendientes = resto.length;
  out.destinatarios = resto;
  out.fallos = envios.fallos;
  return out;
}

async function _conPoolMK(items, n, fn) {
  const res = new Array(items.length); let i = 0;
  async function worker() { while (i < items.length) { const k = i++; res[k] = await fn(items[k], k); } }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return res;
}

// Anota un envío y avisa si NO se pudo guardar (para no mandar el mismo correo dos veces por no saber que ya salió).
async function _registrarEnvioMK(fila) {
  try {
    const r = await fetch(SUPABASE_URL + '/rest/v1/email_envios', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
      body: JSON.stringify(fila)
    });
    return r.ok;
  } catch (e) { return false; }
}

async function _campanaMKPorId(id) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/email_campanas_mk?id=eq.' + encodeURIComponent(id) + '&select=*&limit=1', {
    headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
  });
  const filas = await r.json().catch(function () { return null; });
  return Array.isArray(filas) && filas[0] ? filas[0] : null;
}

function _escHtmlCorreo(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ── Enlace firmado del correo "le falta su foto" ─────────────────────────
// Antes el botón llevaba a editar.html?uid=..., y esa página manda al inicio a quien no tenga la sesión abierta
// en ese navegador (pasa con el navegador interno de Gmail, o abriendo el correo en otro teléfono): nunca llegaba
// a poder subir la foto. Ahora el enlace trae un código firmado que prueba que el correo llegó a su dueño.
// Vale 7 días y solo sirve para ESA mascota con ESE correo; si cambia el correo, deja de servir.
function _secretoEnlaceFoto() {
  return require('crypto').createHash('sha256').update('petmi-enlace-foto-v1|' + (WIX_API_KEY || '') + '|' + SUPABASE_SERVICE_KEY).digest();
}
function _firmaEnlaceFoto(uid, email, exp) {
  return require('crypto').createHmac('sha256', _secretoEnlaceFoto()).update('foto|' + String(uid).toLowerCase() + '|' + String(email).trim().toLowerCase() + '|' + exp).digest('base64url');
}
function _crearEnlaceFoto(uid, email, dias) {
  const exp = Math.floor(Date.now() / 1000) + (dias || 7) * 86400;
  return exp.toString(36) + '.' + _firmaEnlaceFoto(uid, email, exp);
}
function _validarEnlaceFoto(uid, email, t) {
  const partes = String(t || '').split('.');
  if (partes.length !== 2 || !/^[0-9a-z]{1,10}$/.test(partes[0])) return false;
  const exp = parseInt(partes[0], 36);
  if (!exp || exp < Math.floor(Date.now() / 1000)) return false;
  const esperada = Buffer.from(_firmaEnlaceFoto(uid, email, exp)), dada = Buffer.from(partes[1]);
  return esperada.length === dada.length && require('crypto').timingSafeEqual(esperada, dada);
}

// Correo "a tu mascota le falta su foto" (mismo diseño que los demás correos de PetMi).
function _htmlRecordatorioFoto(nombre, dueno, uid, envioId, email) {
  const n = _escHtmlCorreo(nombre), d = _escHtmlCorreo(dueno);
  const destino = 'https://app.revistapetmi.com/editar.html?uid=' + encodeURIComponent(uid) + (email ? '&t=' + _crearEnlaceFoto(uid, email) : '');
  // Con seguimiento si hay id de envío (el & va como &amp; porque está dentro de un atributo HTML)
  const link = envioId ? _linkRastreado(envioId, 'recordatorio_foto', 'editar', destino).replace(/&/g, '&amp;') : destino;
  return '<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body>'
    + '<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto">'
    + '<div style="background:#00B4B4;padding:28px;text-align:center;border-radius:12px 12px 0 0">'
    + '<div style="display:inline-block;background:#fff;border-radius:12px;padding:8px 18px"><img src="https://app.revistapetmi.com/logopetmi.png" alt="PetMi" style="height:36px;width:auto;display:block"></div>'
    + '</div>'
    + '<div style="background:#fff;padding:28px;border:1px solid #eee">'
    + '<h2 style="color:#1a1a2e;margin-top:0;text-align:center">A ' + n + ' le falta su mejor foto &#128062;</h2>'
    + '<p style="color:#555;line-height:1.7;font-size:14px;text-align:center">Hola ' + d + '! Notamos que el perfil de ' + n + ' todav&iacute;a no tiene foto &mdash; con una se ve much&iacute;simo mejor su carnet, y una foto clara ayuda mucho si alguna vez se pierde.</p>'
    + '<div style="text-align:center;margin:20px 0"><a href="' + link + '" style="background:#00B4B4;color:#fff;padding:14px 32px;border-radius:24px;text-decoration:none;font-weight:900;font-size:15px">Agregar su foto &rarr;</a></div>'
    + '<p style="text-align:center;color:#999;font-size:12px">Solo toma un minuto.</p>'
    + '<p style="color:#aaa;font-size:12px;margin-top:24px">Con amor, el equipo de PetMi</p>'
    + '</div>'
    + '<div style="background:#F5C842;padding:12px;text-align:center;border-radius:0 0 12px 12px"><p style="margin:0;font-size:12px;color:#555">PetMi Guatemala</p></div>'
    + '</div></body></html>';
}

// Igual que _htmlRecordatorioFoto, pero para varias mascotas del MISMO dueño: un solo correo con un botón por mascota.
function _htmlRecordatorioFotoVarias(items, dueno) {
  const d = _escHtmlCorreo(dueno);
  const filas = items.map(function (it) {
    return '<div style="border:1.5px solid #e0f0f0;border-radius:14px;padding:14px 16px;margin:12px 0;text-align:center">'
      + '<div style="font-size:16px;font-weight:900;color:#1a1a2e;margin-bottom:10px">&#128062; ' + _escHtmlCorreo(it.nombre) + '</div>'
      + '<a href="' + it.link + '" style="background:#00B4B4;color:#fff;padding:12px 26px;border-radius:24px;text-decoration:none;font-weight:900;font-size:14px;display:inline-block">Agregar la foto de ' + _escHtmlCorreo(it.nombre) + '</a></div>';
  }).join('');
  return '<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body>'
    + '<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto">'
    + '<div style="background:#00B4B4;padding:28px;text-align:center;border-radius:12px 12px 0 0">'
    + '<div style="display:inline-block;background:#fff;border-radius:12px;padding:8px 18px"><img src="https://app.revistapetmi.com/logopetmi.png" alt="PetMi" style="height:36px;width:auto;display:block"></div>'
    + '</div>'
    + '<div style="background:#fff;padding:28px;border:1px solid #eee">'
    + '<h2 style="color:#1a1a2e;margin-top:0;text-align:center">A tus mascotas les falta su mejor foto &#128062;</h2>'
    + '<p style="color:#555;line-height:1.7;font-size:14px;text-align:center">Hola ' + d + '! Notamos que estos perfiles todav&iacute;a no tienen foto &mdash; con una buena foto, cada uno luce mucho mejor en PetMi.</p>'
    + filas
    + '<p style="text-align:center;color:#999;font-size:12px">Solo toma un minuto por cada una.</p>'
    + '<p style="color:#aaa;font-size:12px;margin-top:24px">Con amor, el equipo de PetMi</p>'
    + '</div>'
    + '<div style="background:#F5C842;padding:12px;text-align:center;border-radius:0 0 12px 12px"><p style="margin:0;font-size:12px;color:#555">PetMi Guatemala</p></div>'
    + '</div></body></html>';
}

// Envía un correo HTML por la API de Wix (igual que el de los códigos de verificación).
function _limpiarLlaveWix(v) { return String(v || '').trim().replace(/^["'`]+|["'`]+$/g, '').replace(/^Bearer\s+/i, '').trim(); }

// llaveOpcional: solo la usa la prueba de Sistema para probar una llave candidata SIN guardarla; normalmente se usa la de Vercel.
async function _enviarHtmlPorWix(email, asunto, html, etiquetaLog, llaveOpcional) {
  const llaveUsar = llaveOpcional || WIX_API_KEY;
  if (!llaveUsar) return { ok: false, error: 'WIX_API_KEY no configurada' };
  try {
    const r = await fetch('https://www.wixapis.com/email-transmissions/v1/email-transmissions/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': llaveUsar, 'wix-site-id': WIX_SITE_ID },
      body: JSON.stringify({
        emailTransmission: {
          emailSubject: asunto, emailHtmlContent: html,
          senderName: WIX_SENDER_NAME, senderEmailAddress: WIX_SENDER_EMAIL,
          toRecipients: [{ emailAddress: email }], type: 'TRANSACTIONAL'
        },
        idempotencyKey: crypto.randomUUID()
      })
    });
    const bodyTxt = await r.text();
    console.log((etiquetaLog || 'correo') + ' -> Wix status:', r.status, '| respuesta:', bodyTxt);
    if (!r.ok) {
      let parsed; try { parsed = JSON.parse(bodyTxt); } catch (e) { parsed = null; }
      return { ok: false, error: 'Wix ' + r.status + ': ' + ((parsed && parsed.message) || bodyTxt || 'sin detalle').slice(0, 200) };
    }
    let wixId = null; try { const j = JSON.parse(bodyTxt); wixId = (j && j.emailTransmission && j.emailTransmission.id) || null; } catch (e) {}
    return { ok: true, wixId: wixId };
  } catch (eWix) {
    console.error((etiquetaLog || 'correo') + ' -> Wix error:', eWix.message);
    return { ok: false, error: 'Wix: error de conexión' };
  }
}

// Llama a Apps Script (doPost) con tiempo límite. Devuelve { ok, error, data }.
async function _llamarAppsScript(payload, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(function () { ctrl.abort(); }, ms || 8000);
  try {
    const r = await fetch(APPS_SCRIPT_OTP_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), redirect: 'follow', signal: ctrl.signal
    });
    const txt = await r.text();
    let data = null; try { data = JSON.parse(txt); } catch (e) {}
    if (data && data.ok) return { ok: true, data };
    return { ok: false, error: (data && data.error) || 'respuesta no válida de Apps Script', data };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? 'Apps Script no respondió a tiempo' : ('Apps Script: ' + e.message) };
  } finally { clearTimeout(t); }
}

async function _enviarCodigoOTPPorCorreo(email, code, dueno, etiquetaLog) {
  const porWix = await _enviarOTPPorWix(email, code, dueno, etiquetaLog);
  if (porWix.ok) return porWix;
  console.log((etiquetaLog || 'enviarOTP') + ' -> Wix falló ('+porWix.error+'), probando Gmail como respaldo...');

  try {
    const rGas = await fetch(APPS_SCRIPT_OTP_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'enviarOTP', email, code, dueno: dueno || '' })
    });
    const bodyGas = await rGas.text();
    console.log((etiquetaLog || 'enviarOTP') + ' -> Apps Script status:', rGas.status, '| respuesta:', bodyGas);
    let parsed; try { parsed = JSON.parse(bodyGas); } catch(e) { parsed = null; }
    if (!rGas.ok || !parsed || parsed.emailEnviado === false) {
      return { ok: false, error: (parsed && parsed.error) || 'No se pudo enviar el código' };
    }
    return { ok: true };
  } catch(eGas) {
    console.error((etiquetaLog || 'enviarOTP') + ' -> Apps Script error:', eGas.message);
    return { ok: false, error: 'Error de conexión al enviar el código' };
  }
}

// ── Validar que el dominio del correo exista de verdad ──────────
// No manda ningún correo (no consume cuota de Gmail) — solo revisa
// si el dominio tiene registros MX (servidores de correo configurados).
// Detiene dominios inventados al azar; NO detiene un usuario inventado
// sobre un dominio real (ej. gmail.com) — es un filtro parcial, no
// una verificación completa de que la persona sea dueña del correo.
async function dominioTieneCorreoValido(email) {
  try {
    const dominio = String(email || '').split('@')[1];
    if (!dominio) return false;
    const registros = await dns.resolveMx(dominio);
    return Array.isArray(registros) && registros.length > 0;
  } catch (e) {
    return false; // dominio no existe o no tiene MX configurado
  }
}

// Manda un push a TODAS las suscripciones únicas guardadas — usado
// por enviarPushExterno (uid_mascota:'TODOS'), y por la activación de
// eventos y avisos de mascota perdida. Si se pasa "categoria", solo
// manda a quienes no la hayan desactivado en sus preferencias.
//
// Las mascotas angelito NUNCA califican directamente para push de
// eventos/perdidos — en vez de eso, se busca otra mascota VIVA del
// mismo correo (grupo familiar) y se usa SU preferencia para decidir
// si mandar. El push sigue llegando al mismo dispositivo/suscripción
// (nada que ver con qué mascota está "activa" en el navegador), solo
// cambia de quién se toma la preferencia. Si no hay ninguna mascota
// viva en esa familia, no se manda nada para esa suscripción.
async function _enviarPushATodos(payload, categoria) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/push_subscriptions?select=uid_mascota', {
    headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
  });
  const rows = await r.json();
  let uidsUnicos = [...new Set((rows || []).map(x => x.uid_mascota))];
  if (!uidsUnicos.length) return { count: 0, uids: [] };

  const camposExtra = categoria ? ',' + categoria : '';
  const rInfo = await fetch(
    SUPABASE_URL + '/rest/v1/mascotas?uid=in.(' + uidsUnicos.map(u => '"' + u + '"').join(',') + ')&select=uid,email,angelito' + camposExtra,
    { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
  );
  const infoRows = await rInfo.json();
  const infoPorUid = {};
  (infoRows || []).forEach(x => { infoPorUid[String(x.uid || '').toUpperCase()] = x; });

  // Para cada email con al menos una mascota angelito en la lista, buscar
  // una mascota viva del mismo correo para usar como reemplazo.
  const emailsConAngelito = [...new Set(Object.values(infoPorUid).filter(x => x.angelito).map(x => x.email).filter(Boolean))];
  let reemplazoPorEmail = {};
  if (emailsConAngelito.length) {
    const rFam = await fetch(
      SUPABASE_URL + '/rest/v1/mascotas?angelito=eq.false&email=in.(' + emailsConAngelito.map(e => '"' + e + '"').join(',') + ')&select=uid,email' + camposExtra,
      { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
    );
    (await rFam.json() || []).forEach(x => { if (!reemplazoPorEmail[x.email]) reemplazoPorEmail[x.email] = x; });
  }

  // pushUid = a quién se le manda el push de verdad (el dispositivo real,
  // nunca cambia — no se puede "mover" una suscripción a otra mascota).
  // mensajeUid = bajo cuál mascota se guarda el mensaje en el buzón — para
  // una angelito, se guarda bajo su reemplazo vivo, para que alguien lo vea.
  const pares = uidsUnicos.map(u => {
    const info = infoPorUid[String(u || '').toUpperCase()];
    if (!info) return null; // suscripción huérfana, sin mascota asociada
    if (info.angelito) {
      const reemplazo = reemplazoPorEmail[info.email];
      if (!reemplazo) return null; // angelito sin ninguna mascota viva en su familia
      if (categoria && reemplazo[categoria] === false) return null;
      return { pushUid: u, mensajeUid: reemplazo.uid };
    }
    if (categoria && info[categoria] === false) return null;
    return { pushUid: u, mensajeUid: u };
  }).filter(Boolean);

  await Promise.all(pares.map(p => _enviarPush(p.pushUid, payload)));
  const uidsMensaje = [...new Set(pares.map(p => p.mensajeUid))];
  return { count: pares.length, uids: uidsMensaje };
}

// Guarda un mensaje de "PETMI-OFICIAL" en el buzón de cada uid — mismo
// patrón que el mensaje de bienvenida al registrarse. Para que un aviso
// masivo no solo salga como notificación (que se puede perder/descartar)
// sino que también quede guardado en Mensajes dentro de la app.
async function _enviarMensajeOficialAUids(uids, mensaje) {
  if (!uids || !uids.length) return;
  await Promise.all(uids.map(u => fetch(SUPABASE_URL + '/rest/v1/conversaciones', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
    body: JSON.stringify({ uid_emisor: 'PETMI-OFICIAL', uid_receptor: u, mensaje, leido: false })
  }).catch(() => {})));
}

// Limpia la lista de fotos adicionales de un producto: solo URLs http(s),
// sin repetidas, máximo 10. Al crear, si viene vacía no se manda nada (así
// no falla si la columna "imagenes" todavía no existe); al actualizar
// (siempre=true) se manda aunque esté vacía para poder borrarlas todas.
// Stock de un producto: vacío/null = sin límite; si no, un número entero de 0 en adelante.
function validarStockProducto(v) {
  if (v === null || v === undefined || v === '') return { ok: true, valor: null };
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 100000) return { ok: false };
  return { ok: true, valor: n };
}

function limpiarImagenesProducto(lista, siempre) {
  const limpia = [];
  (Array.isArray(lista) ? lista : []).forEach(function (u) {
    if (typeof u === 'string' && /^https?:\/\//i.test(u.trim()) && limpia.indexOf(u.trim()) < 0) limpia.push(u.trim());
  });
  const out = limpia.slice(0, 10);
  return (out.length || siempre) ? { imagenes: out } : {};
}

// Guarda un cambio en UNA fila y confirma que de verdad se guardó. Supabase
// responde "ok" (2xx) aunque no encuentre la fila, así que pedimos de vuelta
// la fila actualizada y comprobamos que sea exactamente una. Si falla (por
// ejemplo, una columna que no existe), devolvemos el motivo real en vez de
// decir "ok" y que el cambio se pierda sin avisar.
async function actualizarUnaFila(tabla, id, campos, filtroExtra) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/' + tabla + '?id=eq.' + encodeURIComponent(id) + (filtroExtra || ''), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=representation' },
    body: JSON.stringify(campos)
  });
  const txt = await r.text().catch(() => '');
  if (!r.ok) {
    console.error('actualizarUnaFila(' + tabla + ') failed:', r.status, txt);
    return { ok: false, error: txt || ('HTTP ' + r.status) };
  }
  let filas = null; try { filas = JSON.parse(txt); } catch (e) {}
  if (!Array.isArray(filas) || filas.length !== 1) return { ok: false, error: 'No se encontró el registro (¿ya fue eliminado?).' };
  return { ok: true, fila: filas[0] };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-key');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const action = req.query.action || '';

  try {
    // ── Guardia: las acciones de administración exigen la clave ──
    if (_ACCIONES_SOLO_ADMIN.has(action)) { if (!(await _adminAutorizado(req, res))) return; }

    // ── getBasic — galería principal ─────────────────────────
    if (action === 'getBasic') {
      const response = await fetch(
        SUPABASE_URL + '/rest/v1/mascotas?uid=neq.PETMI-OFICIAL&select=uid,nombre,apodo,especie,sexo,raza,tipo_fecha,fecha,email,foto,angelito,fecha_angelito,created_at,slug&order=created_at.desc',
        {
          headers: {
            'apikey':        SUPABASE_KEY,
            'Authorization': 'Bearer ' + SUPABASE_KEY
          }
        }
      );
      const data = await response.json();
      // Convertir al formato que espera la galería
      const rows = data.map(m => [
        m.created_at,    // 0 — Fecha Registro (igual que Sheet col A)
        m.uid,           // 1
        m.nombre,        // 2
        m.apodo,         // 3
        m.especie,       // 4
        m.sexo,          // 5
        m.raza,          // 6
        m.tipo_fecha,    // 7
        m.fecha,         // 8
        m.email,         // 9
        m.foto,          // 10
        m.angelito ? 'Si' : 'No', // 11
        m.fecha_angelito, // 12
        m.slug || ''      // 13 — link público legible (ej. "pepe")
      ]);
      return res.status(200).json({ rows });
    }

    // ── getData — datos completos ─────────────────────────────
    if (action === 'getData') {
      // Se pide por páginas de 1000 (Supabase corta en 1000 por consulta) y las más
      // nuevas van primero; las que no tienen fecha de creación (migradas) van al final.
      let data = [];
      for (let off = 0; off < 20000; off += 1000) {
        const response = await fetch(
          SUPABASE_URL + '/rest/v1/mascotas?uid=neq.PETMI-OFICIAL&select=*&order=created_at.desc.nullslast,uid.asc&limit=1000&offset=' + off,
          {
            headers: {
              'apikey':        SUPABASE_KEY,
              'Authorization': 'Bearer ' + SUPABASE_KEY
            }
          }
        );
        const page = await response.json();
        if (!Array.isArray(page)) { if (!data.length) return res.status(500).json({ error: 'No se pudo leer mascotas' }); break; }
        data = data.concat(page);
        if (page.length < 1000) break;
      }
      res.setHeader('Cache-Control', 'no-store');
      const rows = data.map(m => {
        const r = new Array(32).fill('');
        r[0]  = m.created_at     || '';
        r[31] = m.premium === true;
        r[1]  = m.uid            || '';
        r[2]  = m.nombre         || '';
        r[3]  = m.apodo          || '';
        r[4]  = m.especie        || '';
        r[5]  = m.sexo           || '';
        r[6]  = m.raza           || '';
        r[7]  = m.tipo_fecha     || '';
        r[8]  = m.fecha          || '';
        r[9]  = m.zona           || '';
        r[10] = m.dueno          || '';
        r[11] = m.email          || '';
        r[12] = m.whatsapp       || '';
        r[13] = m.veterinario    || '';
        r[15] = m.instagram      || '';
        r[16] = m.alimento       || '';
        r[18] = m.actividades    || '';
        r[20] = m.ofertas        ? 'Si' : 'No';
        r[23] = m.especial       || '';
        r[24] = m.correo_enviado || '';
        r[27] = m.foto           || '';
        r[28] = m.angelito       ? 'Si' : 'No';
        r[29] = m.fecha_angelito || '';
        r[30] = m.notif_mensajes ? 'Si' : 'No';
        return r;
      });
      return res.status(200).json({ rows });
    }

    // ── checkEmail ────────────────────────────────────────────
    if (action === 'checkEmail' || (req.method === 'POST' && req.body && req.body.action === 'checkEmail')) {
      const email = (req.method === 'POST' ? req.body.email : req.query.email) || '';
      if (!email) return res.status(200).json({ found: false, mascotas: [] });

      const response = await fetch(
        SUPABASE_URL + '/rest/v1/mascotas?email=eq.' + encodeURIComponent(email.toLowerCase()) + '&select=*',
        {
          headers: {
            'apikey':        SUPABASE_KEY,
            'Authorization': 'Bearer ' + SUPABASE_KEY
          }
        }
      );
      const data = await response.json();
      const mascotas = data.map(m => ({
        uid:          m.uid            || '',
        nombre:       m.nombre         || '',
        apodo:        m.apodo          || '',
        especie:      m.especie        || '',
        sexo:         m.sexo           || '',
        raza:         m.raza           || '',
        tipoFecha:    m.tipo_fecha     || '',
        tipoPelo:     m.tipo_pelo      || '',
        fecha:        m.fecha          || '',
        zona:         m.zona           || '',
        dueno:        m.dueno          || '',
        email:        m.email          || '',
        whatsapp:     m.whatsapp       || '',
        veterinario:  m.veterinario    || '',
        instagram:    m.instagram      || '',
        alimento:     m.alimento       || '',
        actividades:  m.actividades    || '',
        especial:     m.especial       || '',
        foto:         m.foto           || '',
        angelito:     m.angelito       ? 'Si' : 'No',
        fechaAngelito:m.fecha_angelito || '',
        notifMensajes:m.notif_mensajes ? 'Si' : 'No',
        notifAmigos:  m.notif_amigos   !== false,
        notifPerdidos:m.notif_perdidos !== false,
        notifEventos: m.notif_eventos  !== false,
        ofertas:      m.ofertas        ? 'Si' : 'No',
        premium:      m.premium        === true,
        premium_hasta:m.premium_hasta  || null,
        slug:         m.slug           || ''
      }));

      // Marcar última actividad (no bloqueante — no afecta la respuesta si falla)
      if (mascotas.length) {
        // Detectar reactivación: nunca había tenido actividad Y se registró
        // hace más de 14 días (para no confundir con el primer uso normal
        // de alguien recién registrado)
        const primeraVezConActividad = !data[0].ultima_actividad;
        const antiguedadMs = data[0].created_at ? (Date.now() - new Date(data[0].created_at).getTime()) : 0;
        const esReactivacion = primeraVezConActividad && antiguedadMs > 14 * 86400000;

        fetch(SUPABASE_URL + '/rest/v1/mascotas?email=eq.' + encodeURIComponent(email.toLowerCase()), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
          body: JSON.stringify({ ultima_actividad: new Date().toISOString() })
        }).catch(() => {});

        if (esReactivacion) {
          fetch(SUPABASE_URL + '/rest/v1/puntos', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
            body: JSON.stringify({ email: email.toLowerCase(), accion: 'reactivacion', puntos: 15 })
          }).catch(() => {});
        }
      }

      return res.status(200).json({ found: mascotas.length > 0, mascotas });
    }

    // ── guardarPreferenciasNotif ────────────────────────────────
    if (action === 'guardarPreferenciasNotif' && req.method === 'POST') {
      const { uid, notif_mensajes, notif_amigos, notif_perdidos, notif_eventos } = req.body;
      if (!uid) return res.status(200).json({ ok: false, error: 'Falta uid' });
      const campos = {};
      if (notif_mensajes !== undefined) campos.notif_mensajes = !!notif_mensajes;
      if (notif_amigos   !== undefined) campos.notif_amigos   = !!notif_amigos;
      if (notif_perdidos !== undefined) campos.notif_perdidos = !!notif_perdidos;
      if (notif_eventos  !== undefined) campos.notif_eventos  = !!notif_eventos;
      const r = await fetch(SUPABASE_URL + '/rest/v1/mascotas?uid=eq.' + encodeURIComponent(uid.toUpperCase()), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify(campos)
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── getMensajes ───────────────────────────────────────────
    if (action === 'getMensajes') {
      const uid = (req.query.uid || '').toUpperCase();
      if (!uid) return res.status(200).json({ mensajes: [] });

      const response = await fetch(
        SUPABASE_URL + '/rest/v1/mensajes?uid_mascota=eq.' + encodeURIComponent(uid) + '&select=*&order=created_at.asc',
        {
          headers: {
            'apikey':        SUPABASE_KEY,
            'Authorization': 'Bearer ' + SUPABASE_KEY
          }
        }
      );
      const data = await response.json();
      const mensajes = data.map(m => ({
        fecha:         m.created_at,
        autor:         m.autor         || '',
        mensaje:       m.mensaje       || '',
        nombreMascota: m.nombre_mascota|| ''
      }));
      return res.status(200).json({ mensajes });
    }

    // ── enviarSolicitud ──────────────────────────────────────
    if (action === 'enviarSolicitud' && req.method === 'POST') {
      const { uid_solicitante, uid_receptor, email_solicitante, email_receptor } = req.body;
      const response = await fetch(
        SUPABASE_URL + '/rest/v1/amigos?on_conflict=uid_solicitante,uid_receptor',
        {
          method: 'POST',
          headers: {
            'Content-Type':  'application/json',
            'apikey':        SUPABASE_SERVICE_KEY,
            'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY,
            'Prefer':        'resolution=merge-duplicates,return=minimal'
          },
          body: JSON.stringify({ uid_solicitante, uid_receptor, email_solicitante, email_receptor, estado: 'pendiente' })
        }
      );
      if (response.ok) {
        try {
          const rNom = await fetch(SUPABASE_URL + '/rest/v1/mascotas?uid=eq.' + encodeURIComponent(uid_solicitante) + '&select=nombre', {
            headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
          });
          const nomRows = await rNom.json();
          const nombreSolicitante = (nomRows && nomRows[0] && nomRows[0].nombre) || 'Alguien';
          _enviarPush(uid_receptor, {
            title: '🐾 Nueva solicitud de amistad',
            body: nombreSolicitante + ' quiere ser tu amigo en PetMi',
            url: '/'
          }, 'notif_amigos').catch(() => {});
        } catch(e) { console.error('Push solicitud amistad:', e.message); }
      }
      return res.status(200).json({ ok: response.ok });
    }

    // ── responderSolicitud ────────────────────────────────────
    // ── updateCarnetLayout ────────────────────────────────────
    if (action === 'updateCarnetLayout' && req.method === 'POST') {
      const { uid, layout } = req.body;
      if (!uid || !layout) return res.status(200).json({ ok: false });
      const r = await fetch(
        SUPABASE_URL + '/rest/v1/mascotas?uid=eq.' + encodeURIComponent(uid),
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY, 'Prefer': 'return=minimal' },
          body: JSON.stringify({ carnet_layout: layout })
        }
      );
      return res.status(200).json({ ok: r.ok });
    }

    // ── eliminarAmistad ───────────────────────────────────────
    if (action === 'eliminarAmistad' && req.method === 'POST') {
      const { id } = req.body;
      const response = await fetch(
        SUPABASE_URL + '/rest/v1/amigos?id=eq.' + encodeURIComponent(id),
        {
          method: 'DELETE',
          headers: {
            'apikey':        SUPABASE_SERVICE_KEY,
            'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY,
            'Prefer':        'return=minimal'
          }
        }
      );
      return res.status(200).json({ ok: response.ok });
    }

    if (action === 'responderSolicitud' && req.method === 'POST') {
      const { id, estado } = req.body; // estado: aceptado | rechazado
      const response = await fetch(
        SUPABASE_URL + '/rest/v1/amigos?id=eq.' + encodeURIComponent(id),
        {
          method: 'PATCH',
          headers: {
            'Content-Type':  'application/json',
            'apikey':        SUPABASE_SERVICE_KEY,
            'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY,
            'Prefer':        'return=representation'
          },
          body: JSON.stringify({ estado, updated_at: new Date().toISOString() })
        }
      );
      if (response.ok && estado === 'aceptado') {
        try {
          const rows = await response.json();
          const fila = rows && rows[0];
          if (fila) {
            const rNom = await fetch(SUPABASE_URL + '/rest/v1/mascotas?uid=eq.' + encodeURIComponent(fila.uid_receptor) + '&select=nombre', {
              headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
            });
            const nomRows = await rNom.json();
            const nombreReceptor = (nomRows && nomRows[0] && nomRows[0].nombre) || 'Tu amigo/a';
            _enviarPush(fila.uid_solicitante, {
              title: '🎉 ¡Solicitud aceptada!',
              body: nombreReceptor + ' aceptó tu solicitud de amistad',
              url: '/'
            }, 'notif_amigos').catch(() => {});
          }
        } catch(e) { console.error('Push solicitud aceptada:', e.message); }
        return res.status(200).json({ ok: true });
      }
      return res.status(200).json({ ok: response.ok });
    }

    // ── getAmigos ─────────────────────────────────────────────
    // Devuelve amigos aceptados y solicitudes pendientes de un uid
    if (action === 'getAmigos') {
      const uid = req.query.uid || '';
      if (!uid) return res.status(200).json({ amigos: [], pendientes: [] });

      // Buscar donde es solicitante O receptor
      const [r1, r2] = await Promise.all([
        fetch(SUPABASE_URL + '/rest/v1/amigos?uid_solicitante=eq.' + encodeURIComponent(uid) + '&select=*', {
          headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY }
        }),
        fetch(SUPABASE_URL + '/rest/v1/amigos?uid_receptor=eq.' + encodeURIComponent(uid) + '&select=*', {
          headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY }
        })
      ]);

      const [d1, d2] = await Promise.all([r1.json(), r2.json()]);
      const todas = [...(d1||[]), ...(d2||[])];

      const amigos    = todas.filter(a => a.estado === 'aceptado');
      const pendientes = todas.filter(a => a.estado === 'pendiente');

      // Obtener UIDs de amigos para cargar sus mascotas
      const uidsAmigos = amigos.map(a => a.uid_solicitante === uid ? a.uid_receptor : a.uid_solicitante);

      let mascotasAmigos = [];
      if (uidsAmigos.length > 0) {
        const r3 = await fetch(
          SUPABASE_URL + '/rest/v1/mascotas?uid=in.(' + uidsAmigos.map(u => '"'+u+'"').join(',') + ')&select=uid,nombre,apodo,especie,foto,angelito,slug',
          { headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY } }
        );
        mascotasAmigos = await r3.json();
      }

      return res.status(200).json({ amigos, pendientes, mascotasAmigos });
    }

    // ── getConversaciones (lista, para el inbox) ──────────────
    // ── getConversacionesFamilia — buzón unificado ──────────────
    // A diferencia de getConversaciones (una sola mascota), esta junta
    // las conversaciones de TODAS las mascotas de la cuenta en una sola
    // lista, agrupando por (mi mascota, la otra persona) para poder
    // mostrar con cuál de mis mascotas es cada conversación.
    if (action === 'getConversacionesFamilia') {
      const uidsParam = (req.query.uids || '').split(',').map(u => u.trim().toUpperCase()).filter(Boolean);
      if (!uidsParam.length) return res.status(200).json({ conversaciones: [] });

      const misUids = new Set(uidsParam);
      const orClauses = uidsParam.map(u => 'uid_emisor.eq.' + encodeURIComponent(u) + ',uid_receptor.eq.' + encodeURIComponent(u)).join(',');
      const response = await fetch(
        SUPABASE_URL + '/rest/v1/conversaciones?or=(' + orClauses + ')&order=created_at.desc&limit=500',
        { headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY } }
      );
      const msgs = await response.json();
      if (!msgs || !msgs.length) return res.status(200).json({ conversaciones: [] });

      // Agrupar por (miUid, otroUid) — así una conversación con la misma
      // persona pero dirigida a mascotas mías distintas queda separada.
      const porPar = {};
      msgs.forEach(m => {
        let miUid, otro;
        if (misUids.has(m.uid_emisor)) { miUid = m.uid_emisor; otro = m.uid_receptor; }
        else { miUid = m.uid_receptor; otro = m.uid_emisor; }
        const key = miUid + '|' + otro;
        if (!porPar[key]) {
          porPar[key] = { miUid, otroUid: otro, ultimoMensaje: m.mensaje, ultimaFecha: m.created_at, noLeidos: 0, ultimoEsMio: m.uid_emisor === miUid };
        }
        if (m.uid_receptor === miUid && !m.leido) porPar[key].noLeidos++;
      });

      const pares = Object.values(porPar);
      const todosUids = [...new Set(pares.flatMap(p => [p.miUid, p.otroUid]))];
      let info = {};
      if (todosUids.length) {
        const rMasc = await fetch(
          SUPABASE_URL + '/rest/v1/mascotas?uid=in.(' + todosUids.map(u => '"' + u + '"').join(',') + ')&select=uid,nombre,foto,angelito',
          { headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY } }
        );
        (await rMasc.json() || []).forEach(r => { info[r.uid] = r; });
      }

      const conversaciones = pares.map(p => {
        const otroInfo = info[p.otroUid] || {};
        const miInfo = info[p.miUid] || {};
        return {
          miUid: p.miUid,
          miNombre: miInfo.nombre || 'Mi mascota',
          otroUid: p.otroUid,
          otroNombre: otroInfo.nombre || 'Mascota',
          otroFoto: otroInfo.foto || '',
          otroAngelito: !!otroInfo.angelito,
          ultimoMensaje: p.ultimoMensaje,
          ultimaFecha: p.ultimaFecha,
          ultimoEsMio: p.ultimoEsMio,
          noLeidos: p.noLeidos
        };
      }).sort((a, b) => new Date(b.ultimaFecha) - new Date(a.ultimaFecha));

      return res.status(200).json({ conversaciones });
    }

    if (action === 'getConversaciones') {
      const uid = (req.query.uid || '').toUpperCase();
      if (!uid) return res.status(200).json({ conversaciones: [] });

      const response = await fetch(
        SUPABASE_URL + '/rest/v1/conversaciones?or=(uid_emisor.eq.' + encodeURIComponent(uid) + ',uid_receptor.eq.' + encodeURIComponent(uid) + ')&order=created_at.desc&limit=300',
        { headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY } }
      );
      const msgs = await response.json();
      if (!msgs || !msgs.length) return res.status(200).json({ conversaciones: [] });

      // Agrupar por el "otro" uid — quedarnos con el mensaje más reciente
      // de cada conversación y contar los no leídos que me tocan a mí.
      const porUid = {};
      msgs.forEach(m => {
        const otro = m.uid_emisor === uid ? m.uid_receptor : m.uid_emisor;
        if (!porUid[otro]) {
          porUid[otro] = { otroUid: otro, ultimoMensaje: m.mensaje, ultimaFecha: m.created_at, noLeidos: 0, ultimoEsMio: m.uid_emisor === uid };
        }
        if (m.uid_receptor === uid && !m.leido) porUid[otro].noLeidos++;
      });

      const uids = Object.keys(porUid);
      let mascotasInfo = {};
      if (uids.length) {
        const rMasc = await fetch(
          SUPABASE_URL + '/rest/v1/mascotas?uid=in.(' + uids.map(u => '"' + u + '"').join(',') + ')&select=uid,nombre,foto,angelito',
          { headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY } }
        );
        const rows = await rMasc.json();
        (rows || []).forEach(r => { mascotasInfo[r.uid] = r; });
      }

      const conversaciones = uids.map(u => {
        const info = mascotasInfo[u] || {};
        return {
          otroUid: u,
          otroNombre: info.nombre || 'Mascota',
          otroFoto: info.foto || '',
          otroAngelito: !!info.angelito,
          ultimoMensaje: porUid[u].ultimoMensaje,
          ultimaFecha: porUid[u].ultimaFecha,
          ultimoEsMio: porUid[u].ultimoEsMio,
          noLeidos: porUid[u].noLeidos
        };
      }).sort((a, b) => new Date(b.ultimaFecha) - new Date(a.ultimaFecha));

      return res.status(200).json({ conversaciones });
    }

    // ── getConversacion ──────────────────────────────────────
    if (action === 'getConversacion') {
      const uid1 = req.query.uid1 || '';
      const uid2 = req.query.uid2 || '';
      if (!uid1 || !uid2) return res.status(200).json({ mensajes: [] });

      const response = await fetch(
        SUPABASE_URL + '/rest/v1/conversaciones?or=(and(uid_emisor.eq.' + encodeURIComponent(uid1) + ',uid_receptor.eq.' + encodeURIComponent(uid2) + '),and(uid_emisor.eq.' + encodeURIComponent(uid2) + ',uid_receptor.eq.' + encodeURIComponent(uid1) + '))&order=created_at.desc&limit=50',
        { headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY } }
      );
      const data = await response.json();
      return res.status(200).json({ mensajes: data || [] });
    }

    // ── registrarCanje ─────────────────────────────────────────
    // Guarda la solicitud real de canje (antes se perdía — el botón
    // apuntaba a un placeholder sin llenar) y avisa al admin por correo.
    if (action === 'registrarCanje' && req.method === 'POST') {
      const { email, dueno, premio, puntos } = req.body;
      if (!email || !premio || !puntos) return res.status(200).json({ ok: false, error: 'Faltan campos' });

      const r = await fetch(SUPABASE_URL + '/rest/v1/canjes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ email, dueno: dueno || '', premio, puntos_usados: puntos, estado: 'pendiente' })
      });

      if (r.ok) {
        // Avisar al admin por correo (no bloqueante)
        fetch('https://app.revistapetmi.com/api/submit', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'notificarCanje', email, dueno: dueno || '', premio, puntos })
        }).catch(() => {});
      }

      return res.status(200).json({ ok: r.ok });
    }

    // ── registrarVisitaPerfil ──────────────────────────────────
    if (action === 'registrarVisitaPerfil' && req.method === 'POST') {
      const { uid_mascota } = req.body;
      if (!uid_mascota) return res.status(200).json({ ok: false });
      fetch(SUPABASE_URL + '/rest/v1/visitas_perfil', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ uid_mascota: uid_mascota.toUpperCase() })
      }).catch(() => {});
      return res.status(200).json({ ok: true });
    }

    // ── getAmigoSemanaHistorial ────────────────────────────────
    // Trae todo el historial (más reciente = el actual), con los
    // datos de cada mascota, para la página pública amigo-semana.html
    if (action === 'getAmigoSemanaHistorial') {
      const rHist = await fetch(
        SUPABASE_URL + '/rest/v1/amigo_semana_historial?select=uid_mascota,created_at&order=created_at.desc&limit=60',
        { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
      );
      const historial = await rHist.json();
      if (!Array.isArray(historial) || !historial.length) return res.status(200).json({ historial: [] });

      const uids = [...new Set(historial.map(h => h.uid_mascota))];
      const rMasc = await fetch(
        SUPABASE_URL + '/rest/v1/mascotas?uid=in.(' + uids.map(u => '"' + u + '"').join(',') + ')&select=uid,nombre,apodo,especie,raza,sexo,fecha,tipo_fecha,actividades,foto,especial,slug,email',
        { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
      );
      const mascotasRows = await rMasc.json();
      if (!Array.isArray(mascotasRows)) return res.status(200).json({ historial: [] });
      const porUid = {};
      mascotasRows.forEach(m => { porUid[m.uid] = m; });

      const resultado = historial
        .map(h => {
          const m = porUid[h.uid_mascota];
          if (!m) return null;
          return { fecha: h.created_at, nombre: m.nombre, apodo: m.apodo, especie: m.especie, raza: m.raza, sexo: m.sexo, fechaNac: m.fecha, tipoFecha: m.tipo_fecha, actividades: m.actividades, foto: m.foto, especial: m.especial, slug: m.slug || m.uid, uid: m.uid, email: m.email };
        })
        .filter(Boolean);

      return res.status(200).json({ historial: resultado });
    }

    // ── elegirAmigoSemana ──────────────────────────────────────
    // Elige al azar entre mascotas activas, con foto, con "algo
    // especial" lleno, y que no hayan salido antes. Si ya salieron
    // todas, reinicia el ciclo automáticamente.
    if (action === 'elegirAmigoSemana') {
      const rCandidatos = await fetch(
        SUPABASE_URL + '/rest/v1/mascotas?angelito=eq.false&uid=neq.PETMI-OFICIAL&foto=not.is.null&especial=not.is.null&select=uid,nombre,apodo,especie,raza,sexo,fecha,tipo_fecha,actividades,foto,especial,slug',
        { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
      );
      let candidatos = await rCandidatos.json();
      candidatos = (Array.isArray(candidatos) ? candidatos : []).filter(m => m.foto && m.foto.indexOf('http') >= 0 && m.especial && m.especial.trim());

      if (!candidatos.length) return res.status(200).json({ ok: false, error: 'No hay candidatos calificados (foto + algo especial llenos)' });

      const rHist = await fetch(
        SUPABASE_URL + '/rest/v1/amigo_semana_historial?select=uid_mascota',
        { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
      );
      const historial = await rHist.json();
      const yaSalieron = new Set(Array.isArray(historial) ? historial.map(h => h.uid_mascota) : []);

      let disponibles = candidatos.filter(m => !yaSalieron.has(m.uid));
      let reiniciado = false;
      if (!disponibles.length) {
        // Ya salieron todos — reiniciar el ciclo
        disponibles = candidatos;
        reiniciado = true;
      }

      const elegido = disponibles[Math.floor(Math.random() * disponibles.length)];

      await fetch(SUPABASE_URL + '/rest/v1/amigo_semana_historial', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ uid_mascota: elegido.uid })
      });

      return res.status(200).json({ ok: true, mascota: elegido, reiniciado, totalCandidatos: candidatos.length });
    }

    // ── guardarSuscripcionPush ────────────────────────────────
    if (action === 'guardarSuscripcionPush' && req.method === 'POST') {
      const { uid_mascota, endpoint, p256dh, auth } = req.body;
      if (!uid_mascota || !endpoint || !p256dh || !auth) return res.status(200).json({ ok: false, error: 'Faltan campos' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/push_subscriptions?on_conflict=endpoint', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY,
          'Prefer': 'resolution=merge-duplicates,return=minimal'
        },
        body: JSON.stringify({ uid_mascota, endpoint, p256dh, auth })
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── enviarPushExterno (llamado desde Apps Script) ─────────
    // Permite mandar push desde Code.gs/EmailsMarketing.gs sin que
    // Apps Script tenga que hablar el protocolo VAPID directamente.
    // uid_mascota = 'TODOS' manda a todas las suscripciones (broadcast).
    if (action === 'enviarPushExterno' && req.method === 'POST') {
      const { uid_mascota, title, body, url, tag } = req.body;
      if (!title || !body) return res.status(200).json({ ok: false, error: 'Faltan campos' });
      const payload = { title, body, url: url || '/mensajes.html', tag: tag || '' };

      if (uid_mascota === 'TODOS') {
        const resultado = await _enviarPushATodos(payload);
        return res.status(200).json({ ok: true, destinatarios: resultado.count });
      }

      if (!uid_mascota) return res.status(200).json({ ok: false, error: 'uid_mascota requerido' });
      await _enviarPush(uid_mascota, payload);
      return res.status(200).json({ ok: true });
    }

    // ── enviarMensajePrivado ──────────────────────────────────
    if (action === 'enviarMensajePrivado' && req.method === 'POST') {
      const { uid_emisor, uid_receptor, mensaje } = req.body;
      const response = await fetch(
        SUPABASE_URL + '/rest/v1/conversaciones',
        {
          method: 'POST',
          headers: {
            'Content-Type':  'application/json',
            'apikey':        SUPABASE_KEY,
            'Authorization': 'Bearer ' + SUPABASE_KEY,
            'Prefer':        'return=minimal'
          },
          body: JSON.stringify({ uid_emisor, uid_receptor, mensaje })
        }
      );
      if (response.ok) {
        // Push al receptor (no bloqueante — si falla, el mensaje ya se guardó igual)
        _enviarPush(uid_receptor, {
          title: 'Nuevo mensaje en PetMi',
          body: String(mensaje || '').substring(0, 100),
          url: '/mensajes.html?abrir=' + encodeURIComponent(uid_emisor),
          tag: 'mensaje-' + uid_emisor
        }, 'notif_mensajes').catch(() => {});
      }
      return res.status(200).json({ ok: response.ok });
    }

    // ── marcarLeidos ─────────────────────────────────────────
    if (action === 'marcarLeidos' && req.method === 'POST') {
      const { uid_emisor, uid_receptor } = req.body;
      await fetch(
        SUPABASE_URL + '/rest/v1/conversaciones?uid_emisor=eq.' + encodeURIComponent(uid_emisor) + '&uid_receptor=eq.' + encodeURIComponent(uid_receptor),
        {
          method: 'PATCH',
          headers: {
            'Content-Type':  'application/json',
            'apikey':        SUPABASE_KEY,
            'Authorization': 'Bearer ' + SUPABASE_KEY,
            'Prefer':        'return=minimal'
          },
          body: JSON.stringify({ leido: true })
        }
      );
      return res.status(200).json({ ok: true });
    }

    // ── getMensajesNoLeidos ───────────────────────────────────
    if (action === 'getMensajesNoLeidos') {
      // Acepta "uid" (uno) o "uids" (varios, separados por coma) — para
      // que el contador cuente TODAS las mascotas de la cuenta, no solo
      // la primera (mismo arreglo que ya hicimos en el buzón unificado).
      const uidsParam = req.query.uids
        ? req.query.uids.split(',').map(u => u.trim()).filter(Boolean)
        : (req.query.uid ? [req.query.uid] : []);
      if (!uidsParam.length) return res.status(200).json({ count: 0 });
      const orClauses = uidsParam.map(u => 'uid_receptor.eq.' + encodeURIComponent(u)).join(',');
      const response = await fetch(
        SUPABASE_URL + '/rest/v1/conversaciones?or=(' + orClauses + ')&leido=eq.false&select=id',
        { headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY, 'Prefer': 'count=exact' } }
      );
      const count = parseInt(response.headers.get('content-range')?.split('/')[1] || '0');
      return res.status(200).json({ count });
    }

    // ── EVENTOS ──────────────────────────────────────────────
    if (action === 'getEventos') {
      const tipo = req.query.tipo || '';
      const hoy = new Date().toISOString().split('T')[0];
      let url = SUPABASE_URL + '/rest/v1/eventos?select=*&or=(activo.eq.true,activo.is.null)&fecha=gte.' + hoy + '&order=fecha.asc';
      if (tipo) url += '&tipo=eq.' + encodeURIComponent(tipo);
      const r = await fetch(url, { headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY } });
      return res.status(200).json({ eventos: await r.json() });
    }

    if (action === 'asistirEvento' && req.method === 'POST') {
      const { evento_id, uid_mascota, email } = req.body;
      const r = await fetch(SUPABASE_URL + '/rest/v1/evento_asistentes?on_conflict=evento_id,uid_mascota', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY, 'Prefer': 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ evento_id, uid_mascota, email })
      });
      return res.status(200).json({ ok: r.ok });
    }

    if (action === 'cancelarAsistencia' && req.method === 'POST') {
      const { evento_id, uid_mascota } = req.body;
      const r = await fetch(SUPABASE_URL + '/rest/v1/evento_asistentes?evento_id=eq.' + evento_id + '&uid_mascota=eq.' + encodeURIComponent(uid_mascota), {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY }
      });
      return res.status(200).json({ ok: r.ok });
    }

    if (action === 'getAsistentes') {
      const evento_id = req.query.evento_id || '';
      const r = await fetch(SUPABASE_URL + '/rest/v1/evento_asistentes?evento_id=eq.' + encodeURIComponent(evento_id) + '&select=uid_mascota,email', {
        headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY }
      });
      return res.status(200).json({ asistentes: await r.json() });
    }

    // ── LUGARES ───────────────────────────────────────────────
    if (action === 'getLugares') {
      const tipo = req.query.tipo || '';
      const zona = req.query.zona || '';
      let url = SUPABASE_URL + '/rest/v1/lugares?activo=eq.true&order=nombre.asc';
      if (tipo) url += '&tipo=eq.' + encodeURIComponent(tipo);
      if (zona) url += '&zona=eq.' + encodeURIComponent(zona);
      const r = await fetch(url, { headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY } });
      return res.status(200).json({ lugares: await r.json() });
    }

    if (action === 'ratingLugar' && req.method === 'POST') {
      const { lugar_id, email, rating, comentario } = req.body;
      const r = await fetch(SUPABASE_URL + '/rest/v1/lugar_ratings?on_conflict=lugar_id,email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY, 'Prefer': 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ lugar_id, email, rating, comentario })
      });
      // Actualizar rating promedio
      if (r.ok) {
        const ratings = await fetch(SUPABASE_URL + '/rest/v1/lugar_ratings?lugar_id=eq.' + lugar_id + '&select=rating', {
          headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY }
        }).then(x => x.json());
        const avg = ratings.reduce((s, x) => s + x.rating, 0) / ratings.length;
        await fetch(SUPABASE_URL + '/rest/v1/lugares?id=eq.' + lugar_id, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY, 'Prefer': 'return=minimal' },
          body: JSON.stringify({ rating: Math.round(avg * 10) / 10 })
        });
      }
      return res.status(200).json({ ok: r.ok });
    }

    // ── Enviar evento a revisión (usuarios) ─────────────────────
    if (action === 'enviarEvento' && req.method === 'POST') {
      const { titulo, tipo, fecha, hora, lugar, direccion, descripcion, imagen, link } = req.body;
      if (!titulo || !fecha) return res.status(200).json({ ok: false, error: 'Faltan titulo y fecha' });
      const quien = await _quienEnvia(req.body);   // un organizador con sesión, o el dueño de una mascota
      if (!quien.ok) return res.status(200).json({ ok: false, error: quien.error });
      const payload = { titulo, tipo: tipo||'evento', fecha, hora: hora||null, lugar: lugar||null, direccion: direccion||null, descripcion: descripcion||null, imagen: imagen||null, link: link||null, creado_por: quien.email, activo: false };
      const r = await fetch(SUPABASE_URL + '/rest/v1/eventos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify(payload)
      });
      if (!r.ok) {
        let errBody = '';
        try { errBody = JSON.stringify(await r.json()); } catch(e) { errBody = await r.text().catch(()=>'sin detalle'); }
        console.error('[enviarEvento] Supabase error', r.status, errBody);
        return res.status(200).json({ ok: false, error: errBody, status: r.status });
      }
      return res.status(200).json({ ok: true });
    }

    // ── Enviar lugar a revisión (usuarios) ───────────────────────
    if (action === 'enviarLugar' && req.method === 'POST') {
      const { nombre, tipo, zona, direccion, descripcion, imagen, google_maps, instagram, telefono } = req.body;
      if (!nombre) return res.status(200).json({ ok: false, error: 'Falta el nombre' });
      const quien = await _quienEnvia(req.body);   // un organizador con sesión, o el dueño de una mascota
      if (!quien.ok) return res.status(200).json({ ok: false, error: quien.error });
      const base = { nombre, tipo: tipo||'restaurante', zona, direccion, descripcion, imagen, google_maps, instagram, telefono, activo: false };
      const insertar = function (cuerpo) { return fetch(SUPABASE_URL + '/rest/v1/lugares', { method: 'POST', headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' }, body: JSON.stringify(cuerpo) }); };
      let r = await insertar(Object.assign({}, base, { enviado_por_email: quien.email, enviado_por_uid: quien.uid }));
      if (!r.ok) {
        const t = await r.text().catch(() => '');
        if (/enviado_por/.test(t)) r = await insertar(base);   // aún no se corrió crear_organizadores.sql: se guarda igual, sin quién lo envió
        else console.error('enviarLugar insert failed:', r.status, t);
      }
      return res.status(200).json({ ok: r.ok });
    }

    // ── getActividades ───────────────────────────────────────
    if (action === 'getActividades') {
      const tipo  = req.query.tipo || '';
      const ahora = new Date().toISOString();

      // FIX: separar el or() de expiración del filtro de tipo
      // para que Supabase los combine correctamente como AND implícito
      let url = SUPABASE_URL + '/rest/v1/actividades'
        + '?activo=eq.true'
        + '&or=(expires_at.is.null,expires_at.gte.' + ahora + ')'
        + '&order=created_at.desc'
        + '&limit=100';
      if (tipo) url += '&tipo=eq.' + encodeURIComponent(tipo);

      const r = await fetch(url, { headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY } });
      const data = await r.json();

      // Doble filtro en servidor por seguridad
      const ahora2 = Date.now();
      const actividades = Array.isArray(data) ? data.filter(a => {
        if (!a.activo) return false;
        if (a.expires_at && new Date(a.expires_at).getTime() < ahora2) return false;
        return true;
      }) : [];

      return res.status(200).json({ actividades });
    }

    // ── getAvisosPendientes ───────────────────────────────────────
    if (action === 'getAvisosPendientes') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/actividades?activo=eq.false&order=created_at.desc&select=*', {
        headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY }
      });
      const data = await r.json();
      await _adjuntarOrganizadores(data, function (f) { return f.uid_creador; }, null);
      return res.status(200).json({ ok: true, avisos: data || [] });
    }

    // ── getAvisosAprobados (admin) — mismos avisos, pero ya activos ──
    if (action === 'getAvisosAprobados') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/actividades?activo=eq.true&order=created_at.desc&select=*', {
        headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY }
      });
      const data = await r.json();
      return res.status(200).json({ ok: true, avisos: data || [] });
    }

    // ── editarAviso (admin) ─────────────────────────────────────
    if (action === 'editarAviso' && req.method === 'POST') {
      const { id, titulo, descripcion, fecha, hora, ubicacion, especie, sexo, raza, whatsapp, recompensa } = req.body;
      if (!id) return res.status(200).json({ ok: false, error: 'Falta id' });
      const campos = { titulo, descripcion, fecha: fecha || null, hora: hora || null, ubicacion: ubicacion || null, especie: especie || null, sexo: sexo || null, raza: raza || null, whatsapp: whatsapp || null, recompensa: recompensa || null };
      const r = await fetch(SUPABASE_URL + '/rest/v1/actividades?id=eq.' + encodeURIComponent(id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify(campos)
      });
      if (!r.ok) console.error('editarAviso failed:', r.status, await r.text().catch(() => ''));
      return res.status(200).json({ ok: r.ok });
    }

    // ── aprobarAviso ──────────────────────────────────────────────
    if (action === 'aprobarAviso' && req.method === 'POST') {
      const { id } = req.body;
      const r = await fetch(SUPABASE_URL + '/rest/v1/actividades?id=eq.' + id, {
        method: 'PATCH',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json', 'Prefer': 'return=minimal' },
        body: JSON.stringify({ activo: true })
      });

      // Push masivo para mascotas perdidas (urgente) y eventos nuevos —
      // otros tipos de aviso (plan, busco, adopcion) no lo mandan, para
      // no saturar de notificaciones. Además del push, se guarda el
      // mismo aviso en el buzón de Mensajes (PETMI-OFICIAL) de cada
      // destinatario, para que quede un registro que no se pierda.
      if (r.ok) {
        try {
          const rAv = await fetch(SUPABASE_URL + '/rest/v1/actividades?id=eq.' + id + '&select=tipo,titulo,descripcion,ubicacion,fecha', {
            headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
          });
          const avRows = await rAv.json();
          const av = avRows && avRows[0];
          if (av && av.tipo === 'perdido') {
            const cuerpo = (av.descripcion || '') + (av.ubicacion ? ' · ' + av.ubicacion : '');
            const resultado = await _enviarPushATodos({ title: '🚨 Mascota perdida', body: cuerpo, url: '/avisos.html' }, 'notif_perdidos');
            await _enviarMensajeOficialAUids(resultado.uids, '🚨 Mascota perdida: ' + cuerpo + '<br><a href="https://app.revistapetmi.com/avisos.html" style="color:#00B4B4;font-weight:700">Ver aviso →</a>');
          } else if (av && av.tipo === 'evento') {
            const cuerpo = (av.fecha || '') + (av.ubicacion ? ' · ' + av.ubicacion : '');
            const resultado = await _enviarPushATodos({ title: '🎉 Nuevo evento: ' + (av.titulo || ''), body: cuerpo, url: '/avisos.html' }, 'notif_eventos');
            await _enviarMensajeOficialAUids(resultado.uids, '🎉 Nuevo evento: ' + (av.titulo || '') + ' — ' + cuerpo + '<br><a href="https://app.revistapetmi.com/avisos.html" style="color:#00B4B4;font-weight:700">Ver evento →</a>');
          }
        } catch(e) { console.error('Push aviso:', e.message); }
      }

      return res.status(200).json({ ok: r.ok, status: r.status });
    }

    // ── rechazarAviso ─────────────────────────────────────────────
    if (action === 'rechazarAviso' && req.method === 'POST') {
      const { id } = req.body;
      const r = await fetch(SUPABASE_URL + '/rest/v1/actividades?id=eq.' + id, {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' }
      });
      return res.status(200).json({ ok: r.ok, status: r.status });
    }

    // ── publicarActividad ─────────────────────────────────────────
    if (action === 'publicarActividad' && req.method === 'POST') {
      // Un organizador (sin mascota) solo puede publicar EVENTOS, siempre pendientes de aprobación, y los datos del autor salen de su
      // registro (no de lo que mande la página): así nadie se hace pasar por otro organizador, ni por una mascota, ni por aliado.
      if (req.body && (req.body.organizador_token || String(req.body.uid_creador || '').indexOf('ORG-') === 0)) {
        const org = await _organizadorDeToken(req.body.organizador_token);
        if (!org || org.uid !== String(req.body.uid_creador || '')) return res.status(200).json({ ok: false, error: 'organizador_no_valido' });
        if (req.body.tipo !== 'evento') return res.status(200).json({ ok: false, error: 'tipo_no_permitido' });
        Object.assign(req.body, { nombre_creador: org.organizacion || org.nombre, foto_creador: '', email_creador: org.email, activo_override: false, es_afiliado: false, afiliado_email: null, afiliado_plan: null, afiliado_vence: null });
        delete req.body.whatsapp;
      }
      const { uid_creador, nombre_creador, foto_creador, tipo, categoria, titulo, descripcion, fecha, hora, ubicacion, imagen, especie, sexo, raza, whatsapp, recompensa } = req.body;
      if (!titulo || !uid_creador) return res.status(200).json({ ok: false, error: 'Faltan campos' });
      // Calcular expiración: planes expiran en la fecha del plan, anuncios en 7 días
      let expires_at = null;
      if (tipo === 'plan' && fecha) {
        // Planes de afiliado expiran en la fecha del plan
        expires_at = new Date(fecha + 'T23:59:59').toISOString();
      } else if (tipo === 'evento' && fecha) {
        // Eventos expiran al final de su dia
        expires_at = new Date(fecha + 'T23:59:59').toISOString();
      } else if (tipo !== 'plan') {
        // Avisos normales expiran en 7 dias
        const d = new Date(); d.setDate(d.getDate() + 7);
        expires_at = d.toISOString();
      }
      // perdido = activo inmediato, resto requiere aprobacion admin
      const activo = req.body.activo_override !== undefined ? req.body.activo_override : (tipo === 'perdido');
      const r = await fetch(SUPABASE_URL + '/rest/v1/actividades', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=representation' },
        body: JSON.stringify({ uid_creador, nombre_creador, foto_creador, email_creador: req.body.email_creador||'', tipo, categoria, titulo, descripcion, fecha, hora, ubicacion, imagen, activo, expires_at, especie: especie||null, sexo: sexo||null, raza: raza||null, whatsapp: whatsapp||null, recompensa: recompensa||null })
      });
      if (!r.ok) console.error('publicarActividad insert failed:', r.status, await r.text().catch(() => ''));
      const data = await r.json();
      return res.status(200).json({ ok: r.ok, id: data[0]?.id });
    }

    // ── apuntarse ─────────────────────────────────────────────
    if (action === 'apuntarse' && req.method === 'POST') {
      const { actividad_id, uid_mascota, nombre_mascota, foto_mascota } = req.body;
      const r = await fetch(SUPABASE_URL + '/rest/v1/actividad_apuntes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ actividad_id, uid_mascota, nombre_mascota, foto_mascota })
      });
      return res.status(200).json({ ok: r.ok || r.status === 409 });
    }

    // ── desapuntarse ──────────────────────────────────────────
    if (action === 'desapuntarse' && req.method === 'POST') {
      const { actividad_id, uid_mascota } = req.body;
      const r = await fetch(SUPABASE_URL + '/rest/v1/actividad_apuntes?actividad_id=eq.' + encodeURIComponent(actividad_id) + '&uid_mascota=eq.' + encodeURIComponent(uid_mascota), {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── getApuntes ────────────────────────────────────────────
    if (action === 'getApuntes') {
      const actividad_id = req.query.actividad_id || '';
      const r = await fetch(SUPABASE_URL + '/rest/v1/actividad_apuntes?actividad_id=eq.' + encodeURIComponent(actividad_id) + '&select=*', {
        headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY }
      });
      return res.status(200).json({ apuntes: await r.json() });
    }

    // ── eliminarActividad ─────────────────────────────────────
    if (action === 'eliminarActividad' && req.method === 'POST') {
      const { actividad_id, uid_creador } = req.body;
      // Eliminar solo por id (RLS de Supabase protege el acceso)
      // No filtrar por uid_creador para que "apareció" funcione desde familia.html
      // Usa SUPABASE_SERVICE_KEY (no la anon key) — con RLS activo en "actividades",
      // la anon key devolvía "éxito" sin borrar nada de verdad.
      const r = await fetch(SUPABASE_URL + '/rest/v1/actividades?id=eq.' + encodeURIComponent(actividad_id), {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      if (!r.ok) console.error('eliminarActividad failed:', r.status, await r.text().catch(() => ''));
      return res.status(200).json({ ok: r.ok });
    }

    // ── marcarAparecio ────────────────────────────────────────
    // Elimina la actividad perdido por id sin validar uid_creador
    // Se llama desde familia.html y actividades.html cuando el dueño confirma que apareció
    if (action === 'marcarAparecio' && req.method === 'POST') {
      const { actividad_id } = req.body;
      if (!actividad_id) return res.status(200).json({ ok: false, error: 'actividad_id requerido' });
      // Misma corrección: usar SUPABASE_SERVICE_KEY para que el DELETE sí aplique con RLS activo
      const r = await fetch(SUPABASE_URL + '/rest/v1/actividades?id=eq.' + encodeURIComponent(actividad_id), {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      if (!r.ok) console.error('marcarAparecio failed:', r.status, await r.text().catch(() => ''));
      return res.status(200).json({ ok: r.ok });
    }

    // ── syncMascotas (admin) ─────────────────────────────────
    if (action === 'syncMascotas' && req.method === 'POST') {
      const { mascotas } = req.body;
      if (!mascotas || !mascotas.length) return res.status(200).json({ ok: true, count: 0 });
      const r = await fetch(SUPABASE_URL + '/rest/v1/mascotas?on_conflict=uid', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify(mascotas)
      });
      return res.status(200).json({ ok: r.ok, count: mascotas.length });
    }

    // ── getEventosAdmin ───────────────────────────────────────
    if (action === 'getEventosAdmin') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/eventos?order=created_at.desc', {
        headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY }
      });
      const filas = await r.json();
      await _adjuntarOrganizadores(filas, null, function (f) { return f.creado_por; });
      return res.status(200).json({ eventos: filas });
    }

    // ── getEventosPendientes ──────────────────────────────────
    if (action === 'getEventosPendientes') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/eventos?activo=eq.false&order=created_at.desc', {
        headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY }
      });
      const filas = await r.json();
      await _adjuntarOrganizadores(filas, null, function (f) { return f.creado_por; });
      return res.status(200).json({ eventos: filas });
    }

    // ── toggleEvento (tabla "eventos" — NO es el sistema activo hoy;
    // el real es tipo='evento' dentro de actividades, ver aprobarAviso) ──
    if (action === 'toggleEvento' && req.method === 'POST') {
      const { id, activo } = req.body;
      const r = await fetch(SUPABASE_URL + '/rest/v1/eventos?id=eq.' + encodeURIComponent(id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ activo })
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── eliminarEvento ────────────────────────────────────────
    if (action === 'eliminarEvento' && req.method === 'POST') {
      const { id } = req.body;
      const r = await fetch(SUPABASE_URL + '/rest/v1/eventos?id=eq.' + encodeURIComponent(id), {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── getLugaresAdmin ───────────────────────────────────────
    if (action === 'getLugaresAdmin') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/lugares?order=nombre.asc', {
        headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY }
      });
      const filas = await r.json();
      await _adjuntarOrganizadores(filas, function (f) { return f.enviado_por_uid; }, null);
      return res.status(200).json({ lugares: filas });
    }

    // ── toggleLugar ───────────────────────────────────────────
    if (action === 'toggleLugar' && req.method === 'POST') {
      const { id, activo } = req.body;
      const r = await fetch(SUPABASE_URL + '/rest/v1/lugares?id=eq.' + encodeURIComponent(id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ activo })
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── eliminarLugar ─────────────────────────────────────────
    if (action === 'eliminarLugar' && req.method === 'POST') {
      const { id } = req.body;
      const r = await fetch(SUPABASE_URL + '/rest/v1/lugares?id=eq.' + encodeURIComponent(id), {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ══════════════════════════════════════════════════════════
    // CARRERA A BENEFICIO — inscripciones
    // ══════════════════════════════════════════════════════════

    // ── inscribirCarrera — guarda la inscripción como "pendiente" ──
    // El pago se completa aparte, en el link de Recurrente — el webhook
    // (por separado) es el que marca esta fila como "pagado" cuando
    // confirma el pago, cruzando por email.
    if (action === 'inscribirCarrera' && req.method === 'POST') {
      const { nombre, email, telefono, uid_mascota, nombre_mascota, foto_mascota, talla_playera } = req.body;
      if (!nombre || !email || !email.includes('@')) {
        return res.status(200).json({ ok: false, error: 'Faltan nombre o correo válido' });
      }
      const r = await fetch(SUPABASE_URL + '/rest/v1/carrera_inscripciones', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=representation' },
        body: JSON.stringify({
          nombre, email: email.trim().toLowerCase(), telefono: telefono || null,
          uid_mascota: uid_mascota || null, nombre_mascota: nombre_mascota || null,
          foto_mascota: foto_mascota || null, talla_playera: talla_playera || null,
          estado: 'pendiente'
        })
      });
      if (!r.ok) {
        const errTxt = await r.text().catch(() => '');
        console.error('inscribirCarrera failed:', r.status, errTxt);
        return res.status(200).json({ ok: false, error: errTxt });
      }
      const data = await r.json();
      return res.status(200).json({ ok: true, id: data[0]?.id });
    }

    // ── getEstadoInscripcionCarrera — consulta si ya pagó ────────
    if (action === 'getEstadoInscripcionCarrera') {
      const email = (req.query.email || '').trim().toLowerCase();
      if (!email) return res.status(200).json({ found: false });
      const r = await fetch(
        SUPABASE_URL + '/rest/v1/carrera_inscripciones?email=eq.' + encodeURIComponent(email) + '&select=*&order=created_at.desc&limit=1',
        { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
      );
      const data = await r.json();
      if (!Array.isArray(data) || !data.length) return res.status(200).json({ found: false });
      return res.status(200).json({ found: true, inscripcion: data[0] });
    }

    // ── getInscripcionesCarreraAdmin (admin) ─────────────────────
    if (action === 'getInscripcionesCarreraAdmin') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/carrera_inscripciones?select=*&order=created_at.desc', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const data = await r.json();
      return res.status(200).json({ inscripciones: Array.isArray(data) ? data : [] });
    }

    // ══════════════════════════════════════════════════════════
    // CONCURSOS — envío de fotos y votación pública
    // ══════════════════════════════════════════════════════════

    // ── enviarConcurso — el dueño sube la foto de su mascota ────
    if (action === 'enviarConcurso' && req.method === 'POST') {
      const { concurso, uid_mascota, nombre_mascota, foto_url, caption, email } = req.body;
      if (!concurso || !uid_mascota || !foto_url || !email) {
        return res.status(200).json({ ok: false, error: 'Faltan campos (concurso, uid_mascota, foto_url, email)' });
      }
      const r = await fetch(SUPABASE_URL + '/rest/v1/concurso_entradas', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({
          concurso,
          uid_mascota: uid_mascota.toUpperCase(),
          nombre_mascota: nombre_mascota || '',
          foto_url,
          caption: caption || '',
          email: email.trim().toLowerCase(),
          activo: true,
          votos: 0
        })
      });
      if (!r.ok) {
        const errTxt = await r.text().catch(() => '');
        console.error('enviarConcurso failed:', r.status, errTxt);
        return res.status(200).json({ ok: false, error: errTxt || ('HTTP ' + r.status) });
      }
      return res.status(200).json({ ok: true });
    }

    // ── getConcursoEntradas (público — galería para votar) ──────
    if (action === 'getConcursoEntradas') {
      const concurso = req.query.concurso || '';
      if (!concurso) return res.status(200).json({ entradas: [] });
      const r = await fetch(
        SUPABASE_URL + '/rest/v1/concurso_entradas?concurso=eq.' + encodeURIComponent(concurso) + '&activo=eq.true&select=*&order=votos.desc',
        { headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY } }
      );
      const data = await r.json();
      return res.status(200).json({ entradas: Array.isArray(data) ? data : [] });
    }

    // ── checkVotoConcurso (lista de mascotas por las que ya voto este email, y cuantos le quedan) ──
    if (action === 'checkVotoConcurso') {
      const concurso = req.query.concurso || '';
      const email = (req.query.email || '').trim().toLowerCase();
      const LIMITE_VOTOS = 5;
      if (!concurso || !email) return res.status(200).json({ votadas: [], restantes: LIMITE_VOTOS });
      const r = await fetch(
        SUPABASE_URL + '/rest/v1/concurso_votos?concurso=eq.' + encodeURIComponent(concurso) + '&email=eq.' + encodeURIComponent(email) + '&select=entrada_id',
        { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
      );
      const data = await r.json();
      const votadas = Array.isArray(data) ? data.map(v => v.entrada_id) : [];
      return res.status(200).json({ votadas, restantes: Math.max(0, LIMITE_VOTOS - votadas.length) });
    }

    // ── votarConcurso — hasta 5 votos por email por concurso, 1 por mascota ──
    // No requiere cuenta de PetMi: cualquiera puede votar solo con su email.
    if (action === 'votarConcurso' && req.method === 'POST') {
      const { concurso, entrada_id, email } = req.body;
      const LIMITE_VOTOS = 5;
      const LIMITE_VOTOS_POR_IP = 5; // igual que el límite por correo — así lo dicen las reglas publicadas del concurso
      if (!concurso || !entrada_id || !email || !email.includes('@')) {
        return res.status(200).json({ ok: false, error: 'Correo inválido' });
      }
      const emailL = email.trim().toLowerCase();

      const dominioValido = await dominioTieneCorreoValido(emailL);
      if (!dominioValido) {
        return res.status(200).json({ ok: false, error: 'Ese correo no parece existir — revisa que esté bien escrito.' });
      }

      const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || 'desconocida';

      const rCheck = await fetch(
        SUPABASE_URL + '/rest/v1/concurso_votos?concurso=eq.' + encodeURIComponent(concurso) + '&email=eq.' + encodeURIComponent(emailL) + '&select=entrada_id',
        { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
      );
      const existentes = await rCheck.json();
      const votadasArr = Array.isArray(existentes) ? existentes.map(v => v.entrada_id) : [];

      if (votadasArr.includes(entrada_id)) {
        return res.status(200).json({ ok: false, ya_voto_esta: true, error: 'Ya votaste por esta mascota' });
      }
      if (votadasArr.length >= LIMITE_VOTOS) {
        return res.status(200).json({ ok: false, limite_alcanzado: true, error: 'Ya usaste tus ' + LIMITE_VOTOS + ' votos en este concurso' });
      }

      // Limite adicional por IP — protege contra alguien inventando muchos
      // correos distintos desde la misma conexion.
      if (ip !== 'desconocida') {
        const rIp = await fetch(
          SUPABASE_URL + '/rest/v1/concurso_votos?concurso=eq.' + encodeURIComponent(concurso) + '&ip=eq.' + encodeURIComponent(ip) + '&select=id',
          { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'count=exact' } }
        );
        const ipVotos = await rIp.json();
        if (Array.isArray(ipVotos) && ipVotos.length >= LIMITE_VOTOS_POR_IP) {
          return res.status(200).json({ ok: false, error: 'Se alcanzó el límite de votos desde esta red. Intenta desde otra conexión.' });
        }
      }

      const rVoto = await fetch(SUPABASE_URL + '/rest/v1/concurso_votos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ concurso, entrada_id, email: emailL, ip })
      });
      if (!rVoto.ok) {
        const errTxt = await rVoto.text().catch(() => '');
        if (rVoto.status === 409 || errTxt.toLowerCase().indexOf('duplicate') >= 0) {
          return res.status(200).json({ ok: false, ya_voto_esta: true, error: 'Ya votaste por esta mascota' });
        }
        console.error('votarConcurso insert failed:', rVoto.status, errTxt);
        return res.status(200).json({ ok: false, error: errTxt || ('HTTP ' + rVoto.status) });
      }

      const rEntrada = await fetch(
        SUPABASE_URL + '/rest/v1/concurso_entradas?id=eq.' + encodeURIComponent(entrada_id) + '&select=votos',
        { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
      );
      const entradaData = await rEntrada.json();
      const votosActuales = (Array.isArray(entradaData) && entradaData[0] && entradaData[0].votos) || 0;
      await fetch(SUPABASE_URL + '/rest/v1/concurso_entradas?id=eq.' + encodeURIComponent(entrada_id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ votos: votosActuales + 1 })
      });

      return res.status(200).json({ ok: true, restantes: LIMITE_VOTOS - votadasArr.length - 1 });
    }

    // ── getConcursoEntradasAdmin (admin — incluye ocultas) ──────
    if (action === 'getConcursoEntradasAdmin') {
      const concurso = req.query.concurso || '';
      let url = SUPABASE_URL + '/rest/v1/concurso_entradas?select=*&order=votos.desc';
      if (concurso) url += '&concurso=eq.' + encodeURIComponent(concurso);
      const r = await fetch(url, { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } });
      const data = await r.json();
      return res.status(200).json({ entradas: Array.isArray(data) ? data : [] });
    }

    // ── toggleConcursoEntrada (admin — ocultar entrada inapropiada) ──
    if (action === 'toggleConcursoEntrada' && req.method === 'POST') {
      const { id, activo } = req.body;
      if (!id) return res.status(200).json({ ok: false });
      const r = await fetch(SUPABASE_URL + '/rest/v1/concurso_entradas?id=eq.' + encodeURIComponent(id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ activo })
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── eliminarConcursoEntrada (admin) ──────────────────────────
    if (action === 'eliminarConcursoEntrada' && req.method === 'POST') {
      const { id } = req.body;
      if (!id) return res.status(200).json({ ok: false });
      const r = await fetch(SUPABASE_URL + '/rest/v1/concurso_entradas?id=eq.' + encodeURIComponent(id), {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── getGaleriaMascota (fotos de concursos para "Mi Galería" en el perfil) ──
    if (action === 'getGaleriaMascota') {
      const uid = (req.query.uid || '').toUpperCase();
      if (!uid) return res.status(200).json({ fotos: [] });
      const r = await fetch(
        SUPABASE_URL + '/rest/v1/concurso_entradas?uid_mascota=eq.' + encodeURIComponent(uid) + '&activo=eq.true&select=id,foto_url,caption,concurso,votos,created_at&order=created_at.desc',
        { headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY } }
      );
      const data = await r.json();
      return res.status(200).json({ fotos: Array.isArray(data) ? data : [] });
    }

    // ── registrarLeadConcurso (guarda el correo de quien vota + su preferencia de contacto) ──
    if (action === 'registrarLeadConcurso' && req.method === 'POST') {
      const { concurso, email, acepta_ofertas } = req.body;
      if (!concurso || !email || !email.includes('@')) return res.status(200).json({ ok: false, error: 'Faltan campos' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/concurso_leads?on_conflict=concurso,email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ concurso, email: email.trim().toLowerCase(), acepta_ofertas: !!acepta_ofertas })
      });
      if (!r.ok) {
        const errTxt = await r.text().catch(() => '');
        console.error('registrarLeadConcurso failed:', r.status, errTxt);
        return res.status(200).json({ ok: false, error: errTxt });
      }
      return res.status(200).json({ ok: true });
    }

    // ── enviarOTPVotoConcurso — codigo de verificacion para votar sin cuenta ──
    // Mismo mecanismo que el login (enviarOTP/verificarOTP), pero SIN exigir
    // que el correo ya tenga una mascota registrada — cualquier correo real
    // puede recibir el codigo, ya que cualquiera puede votar (no solo usuarios
    // de PetMi). Esto evita que se voten con correos inventados al azar.
    if (action === 'enviarOTPVotoConcurso' && req.method === 'POST') {
      const { email } = req.body;
      if (!email || !email.includes('@')) return res.status(200).json({ ok: false, error: 'Correo inválido' });
      const emailL = email.trim().toLowerCase();

      const code = String(Math.floor(100000 + Math.random() * 900000));
      const expires = new Date(Date.now() + 10 * 60 * 1000).toISOString();

      const rSave = await fetch(SUPABASE_URL + '/rest/v1/otp_codes', {
        method: 'POST',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json', 'Prefer': 'return=minimal' },
        body: JSON.stringify({ email: emailL, code, expires_at: expires, used: false })
      });
      if (!rSave.ok) {
        const errTxt = await rSave.text().catch(() => '');
        console.error('enviarOTPVotoConcurso guardar codigo failed:', rSave.status, errTxt);
        return res.status(200).json({ ok: false, error: 'No se pudo generar el código' });
      }

      const resultado = await _enviarCodigoOTPPorCorreo(emailL, code, '', 'enviarOTPVotoConcurso');
      if (!resultado.ok) return res.status(200).json({ ok: false, error: resultado.error });
      return res.status(200).json({ ok: true });
    }

    // ── girarRuletaAdoptado — ruleta especial del 23 sep, un giro
    // por correo, premios limitados (Q100 y baño se controlan en la
    // función de Supabase; ver crear_ruleta_adoptado.sql) ──────────
    if (action === 'girarRuletaAdoptado' && req.method === 'POST') {
      const { email, uid_mascota } = req.body;
      if (!email || !email.includes('@')) return res.status(200).json({ ok: false, error: 'Correo inválido' });
      const emailL = email.trim().toLowerCase();

      const rGiro = await fetch(SUPABASE_URL + '/rest/v1/rpc/girar_ruleta_adoptado', {
        method: 'POST',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email_param: emailL, uid_mascota_param: uid_mascota || null })
      });

      if (!rGiro.ok) {
        const errTxt = await rGiro.text().catch(() => '');
        if (errTxt.includes('ya_giro')) return res.status(200).json({ ok: false, error: 'Este correo ya giró la ruleta — solo se puede una vez.' });
        console.error('girarRuletaAdoptado failed:', rGiro.status, errTxt);
        return res.status(200).json({ ok: false, error: 'No se pudo girar la ruleta. Intenta de nuevo.' });
      }
      const resultado = await rGiro.json();
      const fila = Array.isArray(resultado) ? resultado[0] : resultado;
      return res.status(200).json({ ok: true, premio: fila.premio_resultado, codigo: fila.codigo_resultado });
    }

    // ── girarRuletaWazu (18 sep, movido a Supabase el mismo día) —
    // ruleta pública para Wazu, sin cuenta. 1 giro por teléfono, sin
    // límite de premios. Ya NO pasa por Apps Script/Google Sheets —
    // eso causaba demasiados conflictos de despliegue (doPost
    // duplicado entre varios archivos). Todo directo a Supabase,
    // visible desde el Admin.
    // ── crearReservaCarrera (19 sep) — reserva de bandana para la
    // Carrera Alas de Esperanza. Todo en Supabase, sin Google Sheets.
    // Genera un cupón (15% o 25% si tiene PetzID verificado) y avisa
    // por correo con los datos de recolección (vía Apps Script, solo
    // para el envío del correo — los datos NO viven ahí).
    if (action === 'crearReservaCarrera' && req.method === 'POST') {
      if (!CARRERA_RESERVAS_ABIERTAS) {
        return res.status(200).json({ ok: false, cerrada: true, error: 'La reserva de la Carrera ya cerró. Crea el PetzID de tu mascota en app.revistapetmi.com/registro.html' });
      }
      const { nombre, mascota, telefono, email, tienePetzid, uidPetzid } = req.body || {};
      const telLimpio = String(telefono || '').replace(/\D/g, '');
      const nombreLimpio = String(nombre || '').trim();

      if (!telLimpio || telLimpio.length < 8) return res.status(200).json({ ok: false, error: 'Teléfono inválido.' });
      if (!nombreLimpio) return res.status(200).json({ ok: false, error: 'Escribe tu nombre.' });

      try {
        const descuentoPct = tienePetzid ? 25 : 15;
        const codigoCupon = 'CARRERA-' + Math.random().toString(36).substring(2, 8).toUpperCase();

        const rInsert = await fetch(SUPABASE_URL + '/rest/v1/carrera_reservas', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
          body: JSON.stringify({
            nombre: nombreLimpio, telefono: telLimpio, email: email || null,
            nombre_mascota: mascota || null, tiene_petzid: !!tienePetzid, uid_petzid: uidPetzid || null,
            codigo_cupon: codigoCupon, descuento_pct: descuentoPct
          })
        });

        if (!rInsert.ok) {
          const errTxt = await rInsert.text().catch(() => '');
          if (errTxt.includes('duplicate key') || rInsert.status === 409) {
            return res.status(200).json({ ok: false, error: 'Este teléfono ya reservó una bandana.' });
          }
          console.error('crearReservaCarrera insert error:', rInsert.status, errTxt);
          return res.status(200).json({ ok: false, error: 'No se pudo completar la reserva. Intenta de nuevo.' });
        }

        // Cupón usable en la tienda (misma tabla que usa el checkout)
        await fetch(SUPABASE_URL + '/rest/v1/cupones_tienda', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
          body: JSON.stringify({ codigo: codigoCupon, tipo: 'porcentaje', valor: descuentoPct })
        }).catch(() => {});

        // Correo de confirmación con recordatorio — no bloquea la respuesta
        if (email) {
          fetch(APPS_SCRIPT_OTP_URL, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'notificarReservaCarrera', nombre: nombreLimpio, mascota: mascota || '', email, codigo: codigoCupon, descuento: descuentoPct })
          }).catch(() => {});
        }

        return res.status(200).json({ ok: true, codigo: codigoCupon, descuento: descuentoPct });
      } catch (eCarrera) {
        console.error('crearReservaCarrera error:', eCarrera.message);
        return res.status(200).json({ ok: false, error: 'Error de conexión. Intenta de nuevo.' });
      }
    }


    // ── girarRuletaWazu (18 sep, movido a Supabase el mismo día) —
    // ruleta pública para Wazu, sin cuenta. 1 giro por teléfono, sin
    // límite de premios. Ya NO pasa por Apps Script/Google Sheets —
    // eso causaba demasiados conflictos de despliegue (doPost
    // duplicado entre varios archivos). Todo directo a Supabase,
    // visible desde el Admin.
    // ── getCarreraReservas (Admin) ───────────────────────────────
    if (action === 'getCarreraReservas') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/carrera_reservas?select=*&order=created_at.desc', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const reservas = await r.json();
      return res.status(200).json({ ok: true, reservas });
    }

    // ── marcarBandanaEntregada (Admin) ────────────────────────────
    if (action === 'marcarBandanaEntregada' && req.method === 'POST') {
      const { id, entregada } = req.body || {};
      if (!id) return res.status(400).json({ ok: false, error: 'Falta id' });
      await fetch(SUPABASE_URL + '/rest/v1/carrera_reservas?id=eq.' + id, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ bandana_entregada: !!entregada })
      });
      return res.status(200).json({ ok: true });
    }

    // ── marcarSorteoGanador (24 sep) — sorteo en vivo de la Carrera.
    // Marca una reserva como ganadora de un premio específico, para
    // que quede guardado (sobrevive un refresh de la página del sorteo).
    if (action === 'marcarSorteoGanador' && req.method === 'POST') {
      const { id, premio } = req.body || {};
      if (!id) return res.status(400).json({ ok: false, error: 'Falta id' });
      await fetch(SUPABASE_URL + '/rest/v1/carrera_reservas?id=eq.' + id, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ es_ganador: true, premio_sorteo: premio || '' })
      });
      return res.status(200).json({ ok: true });
    }

    // ── resetearSorteoCarrera (24 sep) — quita todos los ganadores
    // marcados, para volver a correr el sorteo desde cero. ──────────
    if (action === 'resetearSorteoCarrera' && req.method === 'POST') {
      await fetch(SUPABASE_URL + '/rest/v1/carrera_reservas?es_ganador=eq.true', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ es_ganador: false, premio_sorteo: null })
      });
      return res.status(200).json({ ok: true });
    }

    // ── eliminarReservaCarrera (Admin) ────────────────────────────
    if (action === 'eliminarReservaCarrera' && req.method === 'POST') {
      const { id } = req.body || {};
      if (!id) return res.status(400).json({ ok: false, error: 'Falta id' });
      await fetch(SUPABASE_URL + '/rest/v1/carrera_reservas?id=eq.' + id, {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' }
      });
      return res.status(200).json({ ok: true });
    }

    if (action === 'girarRuletaWazu' && req.method === 'POST') {
      const { nombreMascota, telefono, ultimaCompra, producto } = req.body || {};
      const telLimpio = String(telefono || '').replace(/\D/g, '');
      const nombreLimpio = String(nombreMascota || '').trim();

      if (!telLimpio || telLimpio.length < 8) {
        return res.status(200).json({ ok: false, error: 'Número de teléfono inválido.' });
      }
      if (!nombreLimpio) {
        return res.status(200).json({ ok: false, error: 'Escribe el nombre de tu mascota.' });
      }

      try {
        const WAZU_PREMIOS = ['50% en accesorios FreeDog', '50% off Baños', 'Ozonoterapia GRATIS', '1 Bolsa de treats', '10% off alimento'];
        const premioElegido = WAZU_PREMIOS[Math.floor(Math.random() * WAZU_PREMIOS.length)];

        const rInsert = await fetch(SUPABASE_URL + '/rest/v1/ruleta_wazu_giros', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
          body: JSON.stringify({ nombre_mascota: nombreLimpio, telefono: telLimpio, premio: premioElegido, ultima_compra: ultimaCompra || null, producto: producto || null })
        });

        if (!rInsert.ok) {
          const errTxt = await rInsert.text().catch(() => '');
          if (errTxt.includes('duplicate key') || rInsert.status === 409) {
            return res.status(200).json({ ok: false, error: 'Este número ya participó — solo se permite un giro por teléfono.' });
          }
          console.error('girarRuletaWazu insert error:', rInsert.status, errTxt);
          return res.status(200).json({ ok: false, error: 'No se pudo girar la ruleta. Intenta de nuevo.' });
        }

        return res.status(200).json({ ok: true, premio: premioElegido });
      } catch (eWazu) {
        console.error('girarRuletaWazu error:', eWazu.message);
        return res.status(200).json({ ok: false, error: 'Error de conexión. Intenta de nuevo.' });
      }
    }

    // ── getWazuClientes (Admin — admin-wazu.html) ────────────────
    if (action === 'getWazuClientes') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/wazu_clientes?select=*&order=nombre_cliente.asc', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const clientes = await r.json();
      return res.status(200).json({ ok: true, clientes });
    }

    // ── eliminarWazuCliente (Admin) ───────────────────────────────
    if (action === 'eliminarWazuCliente' && req.method === 'POST') {
      const { id } = req.body || {};
      if (!id) return res.status(400).json({ ok: false, error: 'Falta id' });
      await fetch(SUPABASE_URL + '/rest/v1/wazu_clientes?id=eq.' + id, {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' }
      });
      return res.status(200).json({ ok: true });
    }

    // ── marcarClienteContactado (Admin) ───────────────────────────
    if (action === 'marcarClienteContactado' && req.method === 'POST') {
      const { id, contactado } = req.body || {};
      if (!id) return res.status(400).json({ ok: false, error: 'Falta id' });
      const g = await actualizarUnaFila('wazu_clientes', id, { contactado: !!contactado });
      return res.status(200).json(g.ok ? { ok: true } : { ok: false, error: g.error });
    }

    // ── Promos ganadas en Wazu (2 oct) — lista de personas que ganaron
    // una promo (baño 50%, baño de cortesía, masaje+ozonoterapia, Q50 en
    // accesorios) y a quienes el Admin les escribe por WhatsApp. ──────
    if (action === 'getWazuPromos') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/wazu_promos_ganadas?select=*&order=promo_tipo.asc,nombre.asc&limit=2000', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const promos = await r.json();
      if (!Array.isArray(promos)) return res.status(200).json({ ok: false, error: 'No se pudo leer wazu_promos_ganadas — ¿corriste el SQL?', promos: [] });

      // Visitas a las páginas de promo. Si la tabla todavía no existe
      // (no se ha corrido crear_wazu_promo_visitas.sql), se ignora sin romper nada.
      let visitas = [];
      try {
        const rv = await fetch(SUPABASE_URL + '/rest/v1/wazu_promo_visitas?select=promo_id,evento,created_at&order=created_at.desc&limit=10000', {
          headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
        });
        const dv = await rv.json();
        if (Array.isArray(dv)) visitas = dv;
      } catch (e) { /* sin visitas todavía */ }

      const porPromo = {};
      let vistasTotal = 0, clicsTotal = 0;
      visitas.forEach(function (v) {
        if (v.evento === 'click_registro') clicsTotal++; else vistasTotal++;
        if (!v.promo_id) return;
        const o = porPromo[v.promo_id] || (porPromo[v.promo_id] = { vistas: 0, clics: 0, ultima: null });
        if (v.evento === 'click_registro') o.clics++; else o.vistas++;
        if (!o.ultima || v.created_at > o.ultima) o.ultima = v.created_at;
      });
      promos.forEach(function (p) {
        const o = porPromo[p.id];
        p.vistas = o ? o.vistas : 0;
        p.clics_registro = o ? o.clics : 0;
        p.ultima_visita = o ? o.ultima : null;
      });
      return res.status(200).json({ ok: true, promos, visitas_total: vistasTotal, clics_total: clicsTotal });
    }

    // ── registrarVisitaPromo (2 oct) — la página promo-*.html avisa cuando
    // alguien la abre ("vista") o toca "Crear el ID de mi mascota"
    // ("click_registro"). Es pública (la llama la página, no el Admin). ──
    if (action === 'registrarVisitaPromo' && req.method === 'POST') {
      const { promo_tipo, promo_id, evento } = req.body || {};
      const TIPOS = ['bano50', 'cortesia', 'masaje', 'accesorios'];
      if (TIPOS.indexOf(promo_tipo) < 0) return res.status(400).json({ ok: false, error: 'Promo inválida' });
      const ev = evento === 'click_registro' ? 'click_registro' : 'vista';
      const uuidOk = typeof promo_id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(promo_id);
      const hdr = { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' };

      // La misma persona recargando la página en 10 minutos cuenta una sola vez.
      if (uuidOk && ev === 'vista') {
        const desde = new Date(Date.now() - 10 * 60 * 1000).toISOString();
        const rd = await fetch(SUPABASE_URL + '/rest/v1/wazu_promo_visitas?select=id&promo_id=eq.' + promo_id + '&evento=eq.vista&created_at=gte.' + encodeURIComponent(desde) + '&limit=1', {
          headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
        });
        const dd = await rd.json().catch(function () { return []; });
        if (Array.isArray(dd) && dd.length) return res.status(200).json({ ok: true, repetida: true });
      }

      const fila = { promo_tipo: promo_tipo, evento: ev, promo_id: uuidOk ? promo_id : null };
      let ri = await fetch(SUPABASE_URL + '/rest/v1/wazu_promo_visitas', { method: 'POST', headers: hdr, body: JSON.stringify(fila) });
      if (!ri.ok && uuidOk) {
        // El id del link ya no existe (ej. se borró a la persona): se cuenta como visita anónima.
        fila.promo_id = null;
        ri = await fetch(SUPABASE_URL + '/rest/v1/wazu_promo_visitas', { method: 'POST', headers: hdr, body: JSON.stringify(fila) });
      }
      return res.status(200).json({ ok: ri.ok });
    }

    if (action === 'marcarWazuPromoContactado' && req.method === 'POST') {
      const { id, contactado } = req.body || {};
      if (!id) return res.status(400).json({ ok: false, error: 'Falta id' });
      const g = await actualizarUnaFila('wazu_promos_ganadas', id, { contactado: !!contactado, contactado_at: contactado ? new Date().toISOString() : null });
      return res.status(200).json(g.ok ? { ok: true, contactado_at: g.fila.contactado_at } : { ok: false, error: g.error });
    }

    // ── crearWazuPromo (2 oct) — agrega a mano a una persona que ganó una promo. ──
    if (action === 'crearWazuPromo' && req.method === 'POST') {
      const { nombre, telefono, promo_tipo, email, notas } = req.body || {};
      const PROMOS_WAZU = { bano50: '50% OFF en baño', cortesia: 'Baño de cortesía', masaje: 'Masaje + Ozonoterapia', accesorios: 'Q50 en accesorios' };
      const nom = String(nombre || '').trim().slice(0, 120);
      if (!nom) return res.status(200).json({ ok: false, error: 'Escribe el nombre.' });
      if (!PROMOS_WAZU[promo_tipo]) return res.status(200).json({ ok: false, error: 'Elige la promo.' });
      const dig = String(telefono || '').replace(/\D/g, '');
      let wa = null;
      if (dig.length === 8) wa = '502' + dig;
      else if (dig.length === 11 && dig.indexOf('502') === 0) wa = dig;
      if (!wa) return res.status(200).json({ ok: false, error: 'El teléfono debe tener 8 dígitos (Guatemala).' });
      const fila = {
        nombre: nom, promo_tipo: promo_tipo, promo: PROMOS_WAZU[promo_tipo],
        telefono: String(telefono).trim().slice(0, 40), telefono_wa: wa,
        email: String(email || '').trim().slice(0, 200) || null,
        notas: String(notas || '').trim().slice(0, 500) || null
      };
      const r = await fetch(SUPABASE_URL + '/rest/v1/wazu_promos_ganadas', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=representation' },
        body: JSON.stringify(fila)
      });
      const txt = await r.text().catch(() => '');
      // Ya existe esa misma persona con esa misma promo (índice único nombre + promo).
      if (r.status === 409 || txt.indexOf('23505') >= 0) return res.status(200).json({ ok: false, error: 'Ya existe "' + nom + '" con esa misma promo.' });
      let out = null; try { out = JSON.parse(txt); } catch (e) {}
      if (!r.ok || !Array.isArray(out) || !out[0]) {
        console.error('crearWazuPromo failed:', r.status, txt);
        return res.status(200).json({ ok: false, error: 'No se pudo guardar. ' + (txt || ('HTTP ' + r.status)) });
      }
      return res.status(200).json({ ok: true, promo: out[0] });
    }

    if (action === 'eliminarWazuPromo' && req.method === 'POST') {
      const { id } = req.body || {};
      if (!id) return res.status(400).json({ ok: false, error: 'Falta id' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/wazu_promos_ganadas?id=eq.' + encodeURIComponent(id), {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' }
      });
      return res.status(200).json({ ok: r.ok });
    }

    // Corregir el teléfono de alguien (ej. un número que venía mal en el cuaderno).
    if (action === 'actualizarWazuPromoTelefono' && req.method === 'POST') {
      const { id, telefono } = req.body || {};
      if (!id || !telefono) return res.status(400).json({ ok: false, error: 'Falta id o teléfono' });
      const d = String(telefono).replace(/\D/g, '');
      let wa = null;
      if (d.length === 8) wa = '502' + d;
      else if (d.length === 11 && d.indexOf('502') === 0) wa = d;
      if (!wa) return res.status(200).json({ ok: false, error: 'Teléfono inválido — debe tener 8 dígitos (Guatemala).' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/wazu_promos_ganadas?id=eq.' + encodeURIComponent(id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ telefono: String(telefono).trim(), telefono_wa: wa })
      });
      return res.status(200).json({ ok: r.ok, telefono_wa: wa });
    }

    // ── r (2 oct) — link de seguimiento de los correos. Anota el clic y redirige
    // al destino original. Nunca bloquea a la persona: si no se pudo anotar,
    // igual la manda a donde iba. HEAD (revisión de antivirus) no cuenta. ──
    if (action === 'r') {
      const pedido = String(req.query.to || '');
      const destino = _destinoCorreoPermitido(pedido) ? pedido : 'https://app.revistapetmi.com/';
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'GET') {
        const ua = String((req.headers && req.headers['user-agent']) || '');
        const e = String(req.query.e || '');
        const fila = {
          envio_id: _UUID_RE.test(e) ? e : null,
          campana_id: String(req.query.c || '').substring(0, 60) || null,
          boton: String(req.query.b || '').substring(0, 60) || null,
          destino: destino.substring(0, 500),
          es_bot: _esBotCorreo(ua),
          user_agent: ua.substring(0, 200)
        };
        const ctrl = new AbortController();
        const t = setTimeout(function () { ctrl.abort(); }, 1500);
        try {
          await fetch(SUPABASE_URL + '/rest/v1/email_clics', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
            body: JSON.stringify(fila), signal: ctrl.signal
          });
        } catch (eClic) { console.error('registro de clic falló:', eClic.message); }
        finally { clearTimeout(t); }
      }
      res.setHeader('Location', destino);
      return res.status(302).end();
    }

    // ── getReporteCorreos — resumen por campaña: enviados, clics únicos, CTR ──
    if (action === 'getReporteCorreos') {
      if (!(await _adminAutorizado(req, res))) return;   // devuelve correos de personas: solo con la clave
      const H = { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY };
      const [rc, rb] = await Promise.all([
        fetch(SUPABASE_URL + '/rest/v1/email_reporte_campanas?select=*&order=ultimo_envio.desc', { headers: H }),
        fetch(SUPABASE_URL + '/rest/v1/email_reporte_botones?select=*', { headers: H })
      ]);
      const campanas = await rc.json().catch(() => null);
      const botones = await rb.json().catch(() => null);
      if (!Array.isArray(campanas)) return res.status(200).json({ ok: false, error: 'No se pudo leer el reporte — ¿corriste crear_email_tracking.sql?', campanas: [] });
      const lista = Array.isArray(botones) ? botones : [];
      // Nombres que le pusiste a los correos MK (para mostrarlos en vez del código interno)
      const rn = await fetch(SUPABASE_URL + '/rest/v1/email_campanas_mk?select=slug,nombre', { headers: H }).catch(function () { return null; });
      const nombresMK = rn ? await rn.json().catch(function () { return null; }) : null;
      const nombrePorSlug = {}; (Array.isArray(nombresMK) ? nombresMK : []).forEach(function (n) { nombrePorSlug[n.slug] = n.nombre; });
      campanas.forEach(function (c) {
        c.nombre_campana = nombrePorSlug[c.campana_id] || null;
        c.botones = lista.filter(function (b) { return b.campana_id === c.campana_id; })
          .sort(function (a, b) { return b.clics_unicos - a.clics_unicos; });
      });
      return res.status(200).json({ ok: true, campanas: campanas });
    }

    // ── getDetalleCorreos — de una campaña: quién hizo clic (y en qué), quién no, quién falló ──
    if (action === 'getDetalleCorreos') {
      if (!(await _adminAutorizado(req, res))) return;   // devuelve correos de personas: solo con la clave
      const campana = String(req.query.campana_id || '').trim();
      if (!campana) return res.status(400).json({ ok: false, error: 'Falta campana_id' });
      const filtro = 'campana_id=eq.' + encodeURIComponent(campana);
      const envios = await _leerTodoSupabase('email_envios', filtro + '&select=id,email,estado,error,canal,created_at&order=created_at.asc', 5000);
      const clics = await _leerTodoSupabase('email_clics', filtro + '&es_bot=eq.false&select=envio_id,boton,created_at&order=created_at.asc', 20000);
      if (!envios || !clics) return res.status(200).json({ ok: false, error: 'No se pudo leer el detalle — ¿corriste crear_email_tracking.sql?' });
      const porEnvio = {};
      clics.forEach(function (k) { (porEnvio[k.envio_id] = porEnvio[k.envio_id] || []).push(k); });
      const clicaron = [], sinClic = [], fallidos = [];
      envios.forEach(function (e) {
        if (e.estado !== 'enviado') { fallidos.push({ email: e.email, error: e.error || '' }); return; }
        const ks = porEnvio[e.id];
        if (!ks) { sinClic.push(e.email); return; }
        const botones = [];
        ks.forEach(function (k) { if (k.boton && botones.indexOf(k.boton) < 0) botones.push(k.boton); });
        clicaron.push({ email: e.email, clics: ks.length, botones: botones, primer_clic: ks[0].created_at, canal: e.canal });
      });
      clicaron.sort(function (a, b) { return a.primer_clic < b.primer_clic ? 1 : -1; });
      return res.status(200).json({ ok: true, campana_id: campana, enviados: clicaron.length + sinClic.length, clicaron: clicaron, sin_clic: sinClic, fallidos: fallidos, truncado: envios.length >= 5000 });
    }

    // ── feedMeta (2 oct) — archivo (CSV) del catálogo que Meta lee solo cada día ──
    if (action === 'feedMeta') {
      const prods = await _productosActivosTienda();
      if (!prods) return res.status(503).send('No se pudo leer el catálogo. Meta reintentará solo.');
      const filas = [];
      prods.forEach(function (p) { const r = _filaFeedMeta(p); if (r.fila) filas.push(r.fila); });
      const csv = [_COLUMNAS_FEED_META.map(_csvCelda).join(',')]
        .concat(filas.map(function (f) { return _COLUMNAS_FEED_META.map(function (k) { return _csvCelda(f[k]); }).join(','); })).join('\n') + '\n';
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
      return res.status(200).send(csv);
    }

    // ── feedMetaResumen (Admin) — cuántos productos están listos para Meta y por qué otros no ──
    if (action === 'feedMetaResumen') {
      const prods = await _productosActivosTienda();
      if (!prods) return res.status(200).json({ ok: false, error: 'No se pudo leer la tienda.' });
      let incluidos = 0, agotados = 0; const excluidos = [];
      prods.forEach(function (p) {
        const r = _filaFeedMeta(p);
        if (r.fila) { incluidos++; if (r.fila.availability === 'out of stock') agotados++; }
        else excluidos.push({ id: p.id, nombre: _textoPlano(p.nombre) || '(sin nombre)', motivo: r.motivo });
      });
      return res.status(200).json({ ok: true, feed_url: _TIENDA_BASE + '/feed/meta.csv', total: prods.length, incluidos: incluidos, agotados: agotados, excluidos: excluidos });
    }

    // ── producto (2 oct) — página pública de un producto: /producto/<id> ──
    if (action === 'producto') {
      const id = String(req.query.id || '').trim();
      let prod = null;
      if (/^[A-Za-z0-9_-]{1,40}$/.test(id)) {
        const rp = await fetch(SUPABASE_URL + '/rest/v1/tienda_productos?id=eq.' + encodeURIComponent(id) + '&activo=eq.true&select=*&limit=1', {
          headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
        });
        const filas = await rp.json().catch(() => null);
        prod = Array.isArray(filas) && filas[0] ? filas[0] : null;
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (!prod) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(404).send('<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Producto no disponible — Tienda PetMi</title></head>'
          + '<body style="font-family:Arial,sans-serif;text-align:center;padding:60px 20px;background:#f8f7f4"><div style="font-size:56px">&#128062;</div><h1 style="font-size:20px;margin:12px 0">Este producto ya no est&aacute; disponible</h1>'
          + '<a href="/tienda.html" style="display:inline-block;margin-top:14px;background:#1a1a2e;color:#fff;text-decoration:none;font-weight:800;padding:13px 26px;border-radius:99px">Ver la tienda</a></body></html>');
      }
      res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
      return res.status(200).send(_htmlProductoPublico(prod));
    }

    // ═══ Pedidos en línea de la tienda (pago con Recurrente + entrega con mensajero propio) ═══
    // getPedidosOnline — todos los pedidos con sus datos de entrega, y qué avisos mandó Recurrente.
    if (action === 'getPedidosOnline') {
      const H = { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY };
      const [rp, rw, rs] = await Promise.all([
        fetch(SUPABASE_URL + '/rest/v1/pedidos_tienda?select=*&order=created_at.desc&limit=300', { headers: H }),
        fetch(SUPABASE_URL + '/rest/v1/webhook_logs?select=event_type,created_at,firma_valida,payload_completo&event_type=in.(payment_intent.succeeded,bank_transfer_intent.succeeded,balance_intent.succeeded,bank_transfer_intent.pending)&order=created_at.desc&limit=400', { headers: H }),
        fetch(SUPABASE_URL + '/rest/v1/pedidos_tienda?select=entrega_estado&limit=1', { headers: H })
      ]);
      const pedidos = await rp.json().catch(() => null);
      if (!Array.isArray(pedidos)) return res.status(200).json({ ok: false, error: 'No se pudo leer pedidos_tienda.', pedidos: [] });
      const eventos = await rw.json().catch(() => null);
      const porPedido = {};
      (Array.isArray(eventos) ? eventos : []).forEach(function (ev) {
        const pid = ev.payload_completo && ev.payload_completo.metadata && ev.payload_completo.metadata.pedido_id;
        if (!pid) return;
        const o = porPedido[pid] || (porPedido[pid] = { avisos: [], aviso_pago: false, aviso_firma_invalida: false });
        if (o.avisos.indexOf(ev.event_type) < 0) o.avisos.push(ev.event_type);
        if (_EVENTOS_PAGO_OK.indexOf(ev.event_type) >= 0) { if (ev.firma_valida) o.aviso_pago = true; else o.aviso_firma_invalida = true; }
      });
      const lista = pedidos.map(function (p) {
        const av = porPedido[p.id] || { avisos: [], aviso_pago: false, aviso_firma_invalida: false };
        return {
          id: p.id, email: p.email, nombre: p.nombre || '', telefono: p.telefono || '', direccion: p.direccion || '', notas_cliente: p.notas_cliente || '',
          items: p.items || [], total_q: Math.round(Number(p.total_centavos || 0)) / 100, estado: p.estado, checkout_id: p.checkout_id || '',
          entrega_estado: p.entrega_estado || 'por_confirmar', entrega_fecha: p.entrega_fecha || null, entrega_franja: p.entrega_franja || '',
          mensajero: p.mensajero || '', notas_internas: p.notas_internas || '',
          created_at: p.created_at, pagado_at: p.pagado_at || null, confirmado_at: p.confirmado_at || null, en_camino_at: p.en_camino_at || null, entregado_at: p.entregado_at || null,
          avisos: av.avisos, aviso_pago: av.aviso_pago, aviso_firma_invalida: av.aviso_firma_invalida
        };
      });
      const resumen = { por_confirmar: 0, confirmado: 0, en_camino: 0, entregado: 0, problema: 0, pendientes_pago: 0, pagos_por_revisar: 0 };
      lista.forEach(function (p) {
        if (p.estado === 'pagado') { if (resumen[p.entrega_estado] !== undefined) resumen[p.entrega_estado]++; }
        else {
          if (p.estado === 'pendiente') resumen.pendientes_pago++;
          if (p.aviso_pago || p.aviso_firma_invalida) resumen.pagos_por_revisar++;
        }
      });
      return res.status(200).json({ ok: true, pedidos: lista, resumen: resumen, falta_sql: !rs.ok });
    }

    // actualizarEntregaPedido — estado de entrega, día/horario acordado, mensajero, notas y datos de contacto.
    if (action === 'actualizarEntregaPedido' && req.method === 'POST') {
      const b = req.body || {};
      const id = String(b.id || '').trim();
      if (!id) return res.status(400).json({ ok: false, error: 'Falta id' });
      const campos = {};
      if ('entrega_estado' in b) {
        if (_ENTREGA_ESTADOS.indexOf(b.entrega_estado) < 0) return res.status(200).json({ ok: false, error: 'Estado de entrega inválido.' });
        campos.entrega_estado = b.entrega_estado;
        const ahora = new Date().toISOString();
        if (b.entrega_estado === 'confirmado') campos.confirmado_at = ahora;
        if (b.entrega_estado === 'en_camino') campos.en_camino_at = ahora;
        campos.entregado_at = b.entrega_estado === 'entregado' ? ahora : null;
      }
      if ('entrega_fecha' in b) {
        const fch = String(b.entrega_fecha || '').trim();
        if (fch && (!/^\d{4}-\d{2}-\d{2}$/.test(fch) || isNaN(new Date(fch + 'T00:00:00Z').getTime()))) return res.status(200).json({ ok: false, error: 'Fecha de entrega inválida.' });
        campos.entrega_fecha = fch || null;
      }
      if ('entrega_franja' in b) campos.entrega_franja = String(b.entrega_franja || '').trim().slice(0, 60) || null;
      if ('mensajero' in b) campos.mensajero = String(b.mensajero || '').trim().slice(0, 80) || null;
      if ('notas_internas' in b) campos.notas_internas = String(b.notas_internas || '').trim().slice(0, 1000) || null;
      if ('nombre' in b) campos.nombre = String(b.nombre || '').replace(/\s+/g, ' ').trim().slice(0, 80) || null;
      if ('direccion' in b) campos.direccion = String(b.direccion || '').replace(/\s+/g, ' ').trim().slice(0, 300) || null;
      if ('telefono' in b) {
        const dig = String(b.telefono || '').replace(/\D/g, '');
        const tel = dig.length === 8 ? '502' + dig : (dig.length === 11 && dig.indexOf('502') === 0 ? dig : null);
        if (String(b.telefono || '').trim() && !tel) return res.status(200).json({ ok: false, error: 'El WhatsApp debe tener 8 dígitos.' });
        campos.telefono = tel;
      }
      if (!Object.keys(campos).length) return res.status(200).json({ ok: false, error: 'No hay nada que actualizar.' });
      const g = await actualizarUnaFila('pedidos_tienda', id, campos, '&estado=eq.pagado');
      if (!g.ok) return res.status(200).json({ ok: false, error: /^No se encontró/.test(g.error) ? 'No se encontró el pedido, o todavía no está pagado.' : g.error });
      return res.status(200).json({ ok: true, pedido: g.fila });
    }

    // marcarPedidoPagadoManual — para un pago que Recurrente cobró pero cuyo aviso nunca llegó (ver consulta 3 de revisar_pedidos_tienda.sql).
    // Hace lo mismo que el webhook: resta el stock y marca el pedido pagado. No manda correos.
    if (action === 'marcarPedidoPagadoManual' && req.method === 'POST') {
      const id = String((req.body || {}).id || '').trim();
      if (!id) return res.status(400).json({ ok: false, error: 'Falta id' });
      const H = { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY };
      const rg = await fetch(SUPABASE_URL + '/rest/v1/pedidos_tienda?id=eq.' + encodeURIComponent(id) + '&select=*', { headers: H });
      const filas = await rg.json().catch(() => null);
      const pedido = Array.isArray(filas) && filas[0];
      if (!pedido) return res.status(200).json({ ok: false, error: 'No se encontró el pedido.' });
      if (pedido.estado === 'pagado') return res.status(200).json({ ok: true, ya_estaba_pagado: true });
      let stockOk = true;
      for (const item of (pedido.items || [])) {
        try {
          const rs = await fetch(SUPABASE_URL + '/rest/v1/tienda_productos?id=eq.' + encodeURIComponent(item.producto_id) + '&select=stock', { headers: H });
          const pr = await rs.json();
          const stockActual = pr && pr[0] ? pr[0].stock : null;
          if (stockActual != null) {
            await fetch(SUPABASE_URL + '/rest/v1/tienda_productos?id=eq.' + encodeURIComponent(item.producto_id), {
              method: 'PATCH', headers: { 'Content-Type': 'application/json', ...H, 'Prefer': 'return=minimal' },
              body: JSON.stringify({ stock: Math.max(0, stockActual - item.cantidad) })
            });
          }
        } catch (e) { stockOk = false; }
      }
      const g = await actualizarUnaFila('pedidos_tienda', id, { estado: 'pagado', pagado_at: new Date().toISOString() }, '&estado=in.(pendiente,cancelado)');
      if (!g.ok) return res.status(200).json({ ok: false, error: g.error });
      return res.status(200).json({ ok: true, stock_ok: stockOk });
    }

    // cancelarPedidoPendiente — un carrito abandonado: se cancela y, si usó un cupón de un solo uso, se le devuelve.
    if (action === 'cancelarPedidoPendiente' && req.method === 'POST') {
      const id = String((req.body || {}).id || '').trim();
      if (!id) return res.status(400).json({ ok: false, error: 'Falta id' });
      const g = await actualizarUnaFila('pedidos_tienda', id, { estado: 'cancelado' }, '&estado=eq.pendiente');
      if (!g.ok) return res.status(200).json({ ok: false, error: /^No se encontró/.test(g.error) ? 'Solo se pueden cancelar pedidos pendientes.' : g.error });
      let cuponDevuelto = null;
      try {
        const rc = await fetch(SUPABASE_URL + '/rest/v1/cupones_tienda?usado_en_pedido=eq.' + encodeURIComponent(id) + '&usado=eq.true', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=representation' },
          body: JSON.stringify({ usado: false, usado_en_pedido: null })
        });
        const cf = await rc.json().catch(() => null);
        if (Array.isArray(cf) && cf[0]) cuponDevuelto = cf[0].codigo;
      } catch (e) { /* si no se pudo devolver el cupón, el pedido igual quedó cancelado */ }
      return res.status(200).json({ ok: true, cupon_devuelto: cuponDevuelto });
    }

    // ── Quién lee los mensajes del chat interno (solo con la clave: devuelve datos de personas) ──
    if (action === 'getReporteChatOficial') {
      if (!(await _adminAutorizado(req, res))) return;
      const grupos = await _gruposChatOficialMK();
      if (!grupos) return res.status(200).json({ ok: false, error: 'No se pudieron leer los mensajes.' });
      return res.status(200).json({
        ok: true,
        mensajes: grupos.slice(0, 60).map(function (g) {
          return { id: g.id, mensaje: g.texto.slice(0, 220), destinatarios: g.destinatarios, leyeron: g.leyeron,
            pct: g.destinatarios ? Math.round(g.leyeron / g.destinatarios * 100) : 0, copias: g.copias, primer_envio: g.primero, ultimo_envio: g.ultimo };
        })
      });
    }

    if (action === 'getDetalleChatOficial') {
      if (!(await _adminAutorizado(req, res))) return;
      const k = String(req.query.k || '').trim();
      if (!/^[0-9a-f]{12}$/.test(k)) return res.status(400).json({ ok: false, error: 'Falta el mensaje' });
      const grupos = await _gruposChatOficialMK();
      if (!grupos) return res.status(200).json({ ok: false, error: 'No se pudieron leer los mensajes.' });
      const g = grupos.find(function (x) { return x.id === k; });
      if (!g) return res.status(200).json({ ok: false, error: 'No se encontró ese mensaje.' });
      const fila = function (p) { return { email: p.email, dueno: p.dueno, mascotas: p.mascotas, whatsapp: p.whatsapp }; };
      const leyeron = g.lista.filter(function (p) { return p.leyo; });
      const sinLeer = g.lista.filter(function (p) { return !p.leyo; });
      return res.status(200).json({
        ok: true, mensaje: g.texto, destinatarios: g.destinatarios, leyeron_total: g.leyeron, copias: g.copias, primer_envio: g.primero, ultimo_envio: g.ultimo,
        leyeron: leyeron.slice(0, 2000).map(fila), sin_leer: sinLeer.slice(0, 2000).map(fila),
        sin_cuenta: { total: g.sinCuentaTotal, leyeron: g.sinCuentaLeyeron }, truncado: leyeron.length > 2000 || sinLeer.length > 2000
      });
    }

    // ═══ Administrador de correos MK ═══
    // (todas piden la clave de administración, menos bajaCorreo que es el enlace público del correo)
    if (action === 'getCampanasMK') {
      if (!(await _adminAutorizado(req, res))) return;
      const H = { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY };
      const [rc, rr] = await Promise.all([
        fetch(SUPABASE_URL + '/rest/v1/email_campanas_mk?select=*&order=semana.desc.nullslast,creada_at.desc&limit=100', { headers: H }),
        fetch(SUPABASE_URL + '/rest/v1/email_reporte_campanas?select=campana_id,enviados,errores,clics_unicos,clics_total,ultimo_envio', { headers: H })
      ]);
      const camps = await rc.json().catch(function () { return null; });
      if (!Array.isArray(camps)) return res.status(200).json({ ok: false, error: 'FALTA_SQL' });
      const rep = await rr.json().catch(function () { return null; });
      const porSlug = {}; (Array.isArray(rep) ? rep : []).forEach(function (x) { porSlug[x.campana_id] = x; });
      camps.forEach(function (c) {
        const s = porSlug[c.slug] || {};
        c.enviados = s.enviados || 0; c.errores = s.errores || 0; c.clics_unicos = s.clics_unicos || 0; c.clics_total = s.clics_total || 0;
      });
      return res.status(200).json({ ok: true, campanas: camps });
    }

    if (action === 'getResumenAudienciasMK') {
      if (!(await _adminAutorizado(req, res))) return;
      const familias = await _familiasMK();
      if (!familias) return res.status(200).json({ ok: false, error: 'No se pudo leer la lista de mascotas.' });
      const bajas = await _bajasMK();
      if (!bajas) return res.status(200).json({ ok: false, error: 'FALTA_SQL' });
      const segmentos = {};
      _AUDIENCIAS_MK.forEach(function (a) {
        if (a === 'zona' || a === 'cumple' || a === 'raza') return;
        segmentos[a] = familias.filter(function (f) { return _petsDeAudienciaMK(f, a).length > 0; }).length;
      });
      const zonas = {}, razas = {}, meses = new Array(12).fill(0);
      familias.forEach(function (f) {
        const zs = {}, ms = {}, rs = {};
        f.pets.forEach(function (p) {
          const z = _normTextoMK(p.zona);
          if (z) { zs[z] = String(p.zona).trim(); }
          const rz = _normTextoMK(p.raza);
          if (rz) { rs[rz] = String(p.raza).trim(); }
          const m = String(p.fecha || '').match(/^\d{4}-(\d{2})-\d{2}/);
          if (m) ms[parseInt(m[1], 10)] = true;
        });
        Object.keys(zs).forEach(function (k) { zonas[k] = zonas[k] || { zona: zs[k], n: 0 }; zonas[k].n++; });
        Object.keys(rs).forEach(function (k) { razas[k] = razas[k] || { raza: rs[k], n: 0 }; razas[k].n++; });
        Object.keys(ms).forEach(function (k) { if (k >= 1 && k <= 12) meses[k - 1]++; });
      });
      return res.status(200).json({
        ok: true, total_correos: familias.length, segmentos: segmentos,
        zonas: Object.keys(zonas).map(function (k) { return zonas[k]; }).sort(function (a, b) { return b.n - a.n || a.zona.localeCompare(b.zona); }),
        razas: Object.keys(razas).map(function (k) { return razas[k]; }).sort(function (a, b) { return b.n - a.n || a.raza.localeCompare(b.raza); }).slice(0, 300),
        cumple_por_mes: meses, sin_ofertas: familias.filter(function (f) { return f.sin_ofertas; }).length, bajas: bajas.size
      });
    }

    if (action === 'previewAudienciaMK' && req.method === 'POST') {
      if (!(await _adminAutorizado(req, res))) return;
      const b = req.body || {};
      const camp = { slug: b.slug ? String(b.slug) : '', audiencia: String(b.audiencia || 'todos'), audiencia_param: b.audiencia_param, respetar_ofertas: b.respetar_ofertas !== false };
      if (_AUDIENCIAS_MK.indexOf(camp.audiencia) < 0) return res.status(200).json({ ok: false, error: 'Audiencia inválida.' });
      const a = await _calcularAudienciaMK(camp);
      if (a.error) return res.status(200).json({ ok: false, error: a.error });
      return res.status(200).json({
        ok: true, total: a.total, bajas: a.bajas, sin_ofertas: a.sin_ofertas, ya_recibieron: a.ya_recibieron, fallidos: a.fallidos, pendientes: a.pendientes,
        muestra: a.destinatarios.slice(0, 5).map(function (d) { return { email: d.email, nombre: d.dueno, mascotas: d.pets.map(function (p) { return p.nombre; }).join(', ') }; })
      });
    }

    if (action === 'previewEmailMK' && req.method === 'POST') {
      if (!(await _adminAutorizado(req, res))) return;
      const b = req.body || {};
      const c = { slug: 'vista', asunto: String(b.asunto || '').slice(0, 150), titulo: String(b.titulo || '').slice(0, 120), cuerpo: String(b.cuerpo || '').slice(0, 5000),
        imagen_url: String(b.imagen_url || '').slice(0, 500), boton_texto: String(b.boton_texto || '').slice(0, 40), boton_url: String(b.boton_url || '').slice(0, 500), foto_mascota: b.foto_mascota === true, temas: _normTemasMK(b.temas, true).temas };
      const ejemplo = _ejemploMK(b.ejemplo);
      return res.status(200).json({ ok: true, asunto: _tokensMK(c.asunto, ejemplo, false), html: _htmlCampanaMK(c, ejemplo, { vista: true }) });
    }

    if (action === 'guardarCampanaMK' && req.method === 'POST') {
      if (!(await _adminAutorizado(req, res))) return;
      const b = req.body || {};
      const v = _validarCampanaMK(b);
      if (v.error) return res.status(200).json({ ok: false, error: v.error });
      const H = { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY };
      if (b.id) {
        const g = await actualizarUnaFila('email_campanas_mk', String(b.id), { ...v.datos, actualizada_at: new Date().toISOString() });
        return res.status(200).json(g.ok ? { ok: true, campana: g.fila } : { ok: false, error: g.error });
      }
      const base = (v.datos.semana || new Date().toISOString().slice(0, 10)).replace(/-/g, '');
      const slug = 'mk_' + base + '_' + crypto.randomUUID().slice(0, 4);
      const r = await fetch(SUPABASE_URL + '/rest/v1/email_campanas_mk', { method: 'POST', headers: { ...H, 'Prefer': 'return=representation' }, body: JSON.stringify({ ...v.datos, slug: slug }) });
      const txt = await r.text().catch(function () { return ''; });
      let filas = null; try { filas = JSON.parse(txt); } catch (e) {}
      if (!r.ok || !Array.isArray(filas) || !filas[0]) return res.status(200).json({ ok: false, error: /does not exist|schema cache/i.test(txt) ? 'FALTA_SQL' : ('No se pudo guardar. ' + txt) });
      return res.status(200).json({ ok: true, campana: filas[0] });
    }

    if (action === 'eliminarCampanaMK' && req.method === 'POST') {
      if (!(await _adminAutorizado(req, res))) return;
      const id = String((req.body || {}).id || '').trim();
      if (!id) return res.status(400).json({ ok: false, error: 'Falta id' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/email_campanas_mk?id=eq.' + encodeURIComponent(id) + '&estado=eq.borrador', {
        method: 'DELETE', headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=representation' }
      });
      const filas = await r.json().catch(function () { return null; });
      if (!r.ok || !Array.isArray(filas) || !filas.length) return res.status(200).json({ ok: false, error: 'Solo se pueden borrar borradores. Si ya se envió, primero usa "Reiniciar envíos".' });
      return res.status(200).json({ ok: true });
    }

    if (action === 'enviarPruebaMK' && req.method === 'POST') {
      if (!(await _adminAutorizado(req, res))) return;
      const b = req.body || {};
      const para = String(b.email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(para)) return res.status(200).json({ ok: false, error: 'Escribe un correo válido para la prueba.' });
      const v = _validarCampanaMK({ nombre: 'prueba', audiencia: 'todos', ...b });
      if (v.error) return res.status(200).json({ ok: false, error: v.error });
      const ejemplo = _ejemploMK(b.ejemplo);
      const c = { ...v.datos, slug: 'prueba' };
      const r = await _enviarHtmlPorWix(para, '[PRUEBA] ' + _tokensMK(c.asunto, ejemplo, false), _htmlCampanaMK(c, ejemplo, {}), 'pruebaMK');
      return res.status(200).json(r.ok ? { ok: true } : { ok: false, error: r.error });
    }

    if (action === 'enviarLoteMK' && req.method === 'POST') {
      if (!(await _adminAutorizado(req, res))) return;
      const id = String((req.body || {}).id || '').trim();
      const limite = Math.max(1, Math.min(15, parseInt((req.body || {}).limite, 10) || 10));
      const camp = id ? await _campanaMKPorId(id) : null;
      if (!camp) return res.status(200).json({ ok: false, error: 'No se encontró el correo.' });
      if (!camp.asunto || !camp.cuerpo) return res.status(200).json({ ok: false, error: 'El correo no tiene asunto o texto.' });
      const a = await _calcularAudienciaMK(camp);
      if (a.error) return res.status(200).json({ ok: false, error: a.error });
      const lote = a.destinatarios.slice(0, limite);
      if (lote.length && camp.estado !== 'enviando') await actualizarUnaFila('email_campanas_mk', camp.id, { estado: 'enviando' });
      let enviados = 0, errores = 0, quedanPendientes = 0, sinRegistro = 0; const detalle = [];
      await _conPoolMK(lote, 5, async function (d) {
        const envioId = crypto.randomUUID();
        const r = await _enviarHtmlPorWix(d.email, _tokensMK(camp.asunto, d, false), _htmlCampanaMK(camp, d, { envioId: envioId }), 'mk');
        const fila = { id: envioId, campana_id: camp.slug, tipo: 'campana', email: d.email, uid: d.uid || null, estado: r.ok ? 'enviado' : 'error', canal: 'wix', wix_id: r.ok ? (r.wixId || null) : null, error: r.ok ? null : String(r.error || '').slice(0, 200) };
        const guardado = await _registrarEnvioMK(fila);
        if (!guardado) sinRegistro++;
        if (r.ok) enviados++;
        else {
          errores++;
          if (detalle.length < 3) detalle.push({ email: d.email, error: r.error });
          if ((a.fallos.get(d.email) || 0) + 1 < 2) quedanPendientes++;   // todavía le queda un reintento
        }
      });
      const restantes = a.pendientes - lote.length + quedanPendientes;
      if (restantes <= 0 && lote.length) await actualizarUnaFila('email_campanas_mk', camp.id, { estado: 'enviada', ultimo_envio_at: new Date().toISOString() });
      return res.status(200).json({ ok: true, enviados: enviados, errores: errores, restantes: Math.max(0, restantes), detalle_errores: detalle, sin_registro: sinRegistro });
    }

    if (action === 'reiniciarEnviosMK' && req.method === 'POST') {
      if (!(await _adminAutorizado(req, res))) return;
      const id = String((req.body || {}).id || '').trim();
      const camp = id ? await _campanaMKPorId(id) : null;
      if (!camp) return res.status(200).json({ ok: false, error: 'No se encontró el correo.' });
      const H = { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=representation' };
      const slugQ = 'campana_id=eq.' + encodeURIComponent(camp.slug);
      const rc = await fetch(SUPABASE_URL + '/rest/v1/email_clics?' + slugQ, { method: 'DELETE', headers: H });
      const re = await fetch(SUPABASE_URL + '/rest/v1/email_envios?' + slugQ, { method: 'DELETE', headers: H });
      const borrados = await re.json().catch(function () { return null; });
      if (!re.ok) return res.status(200).json({ ok: false, error: 'No se pudo reiniciar.' });
      await actualizarUnaFila('email_campanas_mk', camp.id, { estado: 'borrador', ultimo_envio_at: null });
      return res.status(200).json({ ok: true, envios_borrados: Array.isArray(borrados) ? borrados.length : 0 });
    }

    // ── bajaCorreo — el enlace público "Date de baja" al pie de cada correo ──
    if (action === 'bajaCorreo' && req.method === 'POST') {
      const e = String((req.body || {}).e || '').trim();
      if (!_UUID_RE.test(e)) return res.status(200).json({ ok: false, error: 'Este enlace no es válido.' });
      const H = { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY };
      const rv = await fetch(SUPABASE_URL + '/rest/v1/email_envios?id=eq.' + encodeURIComponent(e) + '&select=email&limit=1', { headers: H });
      const filas = await rv.json().catch(function () { return null; });
      const email = Array.isArray(filas) && filas[0] ? String(filas[0].email || '').toLowerCase() : '';
      if (!email) return res.status(200).json({ ok: false, error: 'Este enlace ya no es válido.' });
      const ri = await fetch(SUPABASE_URL + '/rest/v1/email_bajas?on_conflict=email', {
        method: 'POST', headers: { ...H, 'Content-Type': 'application/json', 'Prefer': 'resolution=ignore-duplicates,return=minimal' },
        body: JSON.stringify({ email: email, origen: 'enlace_correo' })
      });
      return res.status(200).json({ ok: ri.ok, error: ri.ok ? undefined : 'No se pudo procesar. Intenta de nuevo.' });
    }

    // ── eliminarMascotaAdmin (2 oct) — el Admin elimina una mascota. Se borra
    // directo de la base de datos (fuente de verdad) y, como mejor esfuerzo,
    // se quita también su fila del Sheet vía Apps Script. ─────────────────
    if (action === 'eliminarMascotaAdmin' && req.method === 'POST') {
      const uid = String((req.body || {}).uid || '').trim();
      if (!uid) return res.status(400).json({ ok: false, error: 'Falta uid' });
      const rDel = await fetch(SUPABASE_URL + '/rest/v1/mascotas?uid=eq.' + encodeURIComponent(uid), {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=representation' }
      });
      const txtDel = await rDel.text().catch(() => '');
      if (!rDel.ok) {
        console.error('eliminarMascotaAdmin failed:', rDel.status, txtDel);
        return res.status(200).json({ ok: false, error: txtDel || ('HTTP ' + rDel.status) });
      }
      let borradas = null; try { borradas = JSON.parse(txtDel); } catch (e) {}
      if (!Array.isArray(borradas) || borradas.length === 0) {
        return res.status(200).json({ ok: false, error: 'No se encontró la mascota (¿ya fue eliminada?).' });
      }
      const gas = await _llamarAppsScript({ action: 'deleteMascota', uid: uid }, 8000);
      return res.status(200).json({ ok: true, hoja: gas.ok, hojaError: gas.ok ? undefined : gas.error });
    }

    // ── verificarEnlaceFoto — canjea el enlace firmado del correo por el correo del dueño (para abrir su sesión) ──
    if (action === 'verificarEnlaceFoto' && req.method === 'POST') {
      const uid = String((req.body || {}).uid || '').trim();
      const t = String((req.body || {}).t || '').trim();
      const invalido = function () { return res.status(200).json({ ok: false, error: 'Este enlace ya no es válido. Entra con tu correo.' }); };
      if (!uid || !t || t.length > 120) return invalido();
      const rM = await fetch(SUPABASE_URL + '/rest/v1/mascotas?uid=eq.' + encodeURIComponent(uid) + '&select=email,dueno&limit=1', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const filas = await rM.json().catch(() => null);
      const m = Array.isArray(filas) && filas[0];
      if (!m || !m.email || !_validarEnlaceFoto(uid, m.email, t)) return invalido();
      return res.status(200).json({ ok: true, email: String(m.email).trim().toLowerCase(), dueno: m.dueno || '' });
    }

    // ── diagnosticoWix — comprueba, sin cambiar nada, si el servidor puede subir fotos y mandar correos por Wix,
    // y si Apps Script tiene la versión nueva. Nunca devuelve llaves ni valores de variables. Pide la clave de administración. ──
    if (action === 'diagnosticoWix' && req.method === 'POST') {
      if (!(await _adminAutorizado(req, res))) return;
      const para = String((req.body || {}).email || '').trim().toLowerCase();
      if (para && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(para)) return res.status(200).json({ ok: false, error: 'Escribe un correo válido para la prueba.' });
      // Si se pega una llave en "llave", se prueba ESA (sin guardarla ni mostrarla); si no, la que está en Vercel.
      const crudaPrueba = String((req.body || {}).llave || '').slice(0, 4000);
      const llavePrueba = _limpiarLlaveWix(crudaPrueba);
      const llaveUsada = llavePrueba || WIX_API_KEY;
      const out = { clave_definida: !!llaveUsada, llave_de_prueba: !!llavePrueba };
      // Datos SEGUROS de la llave (nunca la llave): sirven para ver si se copió incompleta o con basura
      const cruda = llavePrueba ? crudaPrueba : String(process.env.WIX_API_KEY || '');
      out.clave_info = { longitud: llaveUsada.length, empieza_con_IST: /^IST\./.test(llaveUsada), traia_comillas_o_espacios: cruda !== llaveUsada, partes: llaveUsada ? llaveUsada.split('.').length : 0,
        // Solo si el valor es CORTO (una llave real de Wix tiene cientos de caracteres): primeras 2 letras y la última, para reconocer un valor de relleno
        pista: (llaveUsada.length > 0 && llaveUsada.length < 40) ? (llaveUsada.slice(0, 2) + '…' + llaveUsada.slice(-1)) : '' };
      // Desde dónde está respondiendo ESTE servidor: sirve para comprobar que es el despliegue de Production y el último
      out.servidor = { ambiente: process.env.VERCEL_ENV || '(no es Vercel)', commit: String(process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0, 7), despliegue: String(process.env.VERCEL_URL || '').slice(0, 90) };
      // ¿Los secretos ya viven en variables de Vercel? (Paso 2: solo cuando todos digan sí se pueden quitar del código)
      out.secretos = { supabase: !!process.env.SUPABASE_SERVICE_KEY, svix: !!process.env.RECURRENTE_WEBHOOK_SECRET, vapid: !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY), admin_apps_script: !!process.env.APPS_SCRIPT_SECRET };
      try { const ro = await fetch(SUPABASE_URL + '/rest/v1/organizadores?select=id&limit=1', { headers: _headersSB() }); out.organizadores_tabla = ro.ok; } catch (e) { out.organizadores_tabla = false; }
      // Las tres comprobaciones corren A LA VEZ (antes una tras otra: si Apps Script tardaba, la prueba entera se alargaba).
      // 1) Subir fotos (registro): pedir una dirección de subida no crea ningún archivo
      const probarMedios = async function () {
        if (!llaveUsada) return { ok: false, detalle: 'No hay llave de Wix en el servidor (WIX_API_KEY).' };
        try {
          const r = await fetch('https://www.wixapis.com/site-media/v1/files/generate-upload-url', {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': llaveUsada, 'wix-site-id': WIX_SITE_ID },
            body: JSON.stringify({ mimeType: 'image/jpeg', fileName: 'diagnostico.jpg' })
          });
          const txt = await r.text().catch(() => '');
          // Si Wix contesta con una página web (HTML) en vez de un mensaje, se explica en lugar de mostrar el código de la página.
          const esHtml = /^\s*<(!doctype|html)/i.test(txt);
          return r.ok ? { ok: true, estado: r.status, detalle: 'Puede subir fotos.' }
            : { ok: false, estado: r.status, detalle: esHtml ? ('Wix respondió con una página web (HTTP ' + r.status + ') en vez de un mensaje de error. Suele pasar cuando la llave no tiene acceso a este sitio o no tiene permisos de Medios.') : (txt.slice(0, 160) || ('Wix respondió ' + r.status + ' sin mensaje')) };
        } catch (e) { return { ok: false, detalle: 'No se pudo conectar con Wix: ' + e.message }; }
      };
      // 2) Mandar correos: solo si se escribe un destinatario (manda un correo de prueba real)
      const probarCorreo = async function () {
        if (!para) return { omitido: true, detalle: 'No escribiste un correo para la prueba.' };
        const r = await _enviarHtmlPorWix(para, '🔧 Prueba de PetMi: Wix puede enviar correos', '<div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px"><h2>Prueba de PetMi</h2><p>Si lees esto, el servidor de PetMi sí puede mandar correos por Wix. 🐾</p></div>', 'diagnosticoWix', llaveUsada);
        return r.ok ? { ok: true, detalle: 'Correo de prueba enviado a ' + para + '.' } : { ok: false, detalle: String(r.error || '').slice(0, 200) };
      };
      // 3) Apps Script: pedir el recordatorio de una mascota que no existe no manda nada, pero dice si la acción existe
      const probarAppsScript = async function () {
        const gas = await _llamarAppsScript({ action: 'recordatorioFoto', uid: '__diagnostico__' }, 9000);
        const err = String(gas.error || '');
        // Con qué implementación habla el servidor (solo los últimos 8 caracteres de su ID): en Apps Script cada implementación
        // se actualiza POR SEPARADO, y si se publica en otra, la que llama el servidor se queda con la versión vieja.
        const termina = String(APPS_SCRIPT_OTP_URL).replace(/\/exec.*$/, '').slice(-8);
        if (/no reconocida/i.test(err)) return { ok: false, reconoce_recordatorio: false, termina_en: termina, detalle: 'La versión desplegada de Apps Script no conoce la acción "recordatorioFoto": falta Implementar → Nueva versión.' };
        if (/no respondió/i.test(err)) return { ok: false, reconoce_recordatorio: null, tardo: true, termina_en: termina, detalle: 'Apps Script tardó más de 9 segundos en contestar. Es normal la primera vez después de publicar una versión nueva (arranque en frío): vuelve a tocar "Probar ahora".' };
        if (/Apps Script:|respuesta no válida/i.test(err)) return { ok: false, reconoce_recordatorio: null, termina_en: termina, detalle: err };
        return { ok: true, reconoce_recordatorio: true, termina_en: termina, detalle: 'Apps Script está al día (reconoce el recordatorio de foto).' };
      };
      const [medios, correo, appsScript] = await Promise.all([probarMedios(), probarCorreo(), probarAppsScript()]);
      out.medios = medios; out.correo = correo; out.apps_script = appsScript;
      return res.status(200).json({ ok: true, ...out });
    }

    // ══ Carritos abandonados ══════════════════════════════════════════
    // guardarCarrito — PÚBLICA: la tienda copia aquí el carrito del visitante. Nunca se confía en el precio ni el nombre que manda el
    // navegador: se toman de tienda_productos. El contacto (correo, nombre, WhatsApp) solo se guarda si es válido.
    if (action === 'guardarCarrito' && req.method === 'POST') {
      const b = req.body || {};
      const carritoId = String(b.carrito_id || '').trim();
      if (!_CARRITO_ID_RE.test(carritoId)) return res.status(400).json({ ok: false, error: 'carrito_id inválido' });
      if (JSON.stringify(b).length > 20000) return res.status(400).json({ ok: false, error: 'Solicitud demasiado grande' });
      const visitante = _CARRITO_ID_RE.test(String(b.visitante_id || '')) ? String(b.visitante_id) : null;
      const pedidos = [];
      (Array.isArray(b.items) ? b.items.slice(0, 30) : []).forEach(function (i) {
        const id = String(i && i.producto_id != null ? i.producto_id : '');
        const cant = Math.min(99, Math.max(1, parseInt(i && i.cantidad, 10) || 1));
        if (/^[A-Za-z0-9_-]{1,40}$/.test(id) && !pedidos.some(function (p) { return p.id === id; })) pedidos.push({ id: id, cant: cant });
      });
      const email = String(b.email || '').trim().toLowerCase().slice(0, 120);
      const nombre = String(b.nombre || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      const tel = _telefonoGT(b.telefono);

      const rEx = await fetch(SUPABASE_URL + '/rest/v1/carritos_tienda?carrito_id=eq.' + encodeURIComponent(carritoId) + '&select=estado,items&limit=1', { headers: _headersSB() });
      if (!rEx.ok) return res.status(200).json({ ok: false, error: 'sin_tabla' });   // aún no se corrió crear_carritos_tienda.sql
      const ex = ((await rEx.json().catch(() => [])) || [])[0];
      if (ex && ex.estado === 'comprado') return res.status(200).json({ ok: true, ignorado: 'comprado' });

      let items = [], total = 0;
      if (pedidos.length) {
        const rP = await fetch(SUPABASE_URL + '/rest/v1/tienda_productos?id=in.(' + pedidos.map(function (p) { return p.id; }).join(',') + ')&select=id,nombre,precio,activo', { headers: _headersSB() });
        const prods = await rP.json().catch(() => []);
        const porId = {}; (Array.isArray(prods) ? prods : []).forEach(function (p) { porId[p.id] = p; });
        pedidos.forEach(function (p) {
          const real = porId[p.id];
          if (!real || !real.activo || real.precio == null) return;
          items.push({ producto_id: real.id, nombre: String(real.nombre || '').slice(0, 120), precio: Number(real.precio), cantidad: p.cant });
          total += Math.round(Number(real.precio) * 100) * p.cant;
        });
      }
      if (!items.length && !ex) return res.status(200).json({ ok: true, guardado: false });   // carrito vacío que nunca se guardó: nada que anotar
      // Si ya estaba "en_pago" y el carrito no cambió, se queda en_pago (un envío tardío del navegador no debe degradarlo).
      let estado = items.length ? 'activo' : 'vacio';
      if (ex && ex.estado === 'en_pago' && items.length && _firmaItemsCarrito(ex.items) === _firmaItemsCarrito(items)) estado = 'en_pago';
      const fila = { carrito_id: carritoId, items: items, total_centavos: total, estado: estado, actualizado_at: new Date().toISOString() };
      if (visitante) fila.visitante_id = visitante;
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fila.email = email;
      if (nombre.length >= 2) fila.nombre = nombre;
      if (tel) fila.telefono = tel;
      const rUp = await fetch(SUPABASE_URL + '/rest/v1/carritos_tienda?on_conflict=carrito_id', { method: 'POST', headers: _headersSB({ 'Prefer': 'resolution=merge-duplicates,return=minimal' }), body: JSON.stringify(fila) });
      return res.status(200).json({ ok: rUp.ok, guardado: rUp.ok, estado: estado });
    }

    // getCarritosAbandonados — con clave. Abandonado = agregó cosas o llegó a pagar, y no ha tocado el carrito en las últimas N horas.
    if (action === 'getCarritosAbandonados') {
      if (!(await _adminAutorizado(req, res))) return;
      const horas = Math.max(0, Math.min(720, parseFloat(req.query.horas)));
      const h = isNaN(horas) ? 1 : horas;
      const corte = new Date(Date.now() - h * 3600e3).toISOString();
      const rC = await fetch(SUPABASE_URL + '/rest/v1/carritos_tienda?estado=in.(activo,en_pago)&actualizado_at=lt.' + encodeURIComponent(corte) + '&select=*&order=actualizado_at.desc&limit=500', { headers: _headersSB() });
      if (!rC.ok) return res.status(200).json({ ok: false, error: 'No se pudo leer la tabla carritos_tienda. ¿Ya corriste crear_carritos_tienda.sql en Supabase?' });
      const carritos = await rC.json().catch(() => []);
      // Quien ya compró no cuenta como abandonado: pedido pagado de ese carrito, o una compra posterior con el mismo correo.
      const desde = new Date(Date.now() - 90 * 86400e3).toISOString();
      const rPag = await fetch(SUPABASE_URL + '/rest/v1/pedidos_tienda?estado=in.(' + _PEDIDO_PAGADO_ESTADOS.join(',') + ')&created_at=gt.' + encodeURIComponent(desde) + '&select=id,email,created_at&limit=2000', { headers: _headersSB() });
      const pagados = rPag.ok ? ((await rPag.json().catch(() => [])) || []) : [];
      const idsPagados = new Set(pagados.map(function (p) { return String(p.id); }));
      const ultimaCompraPorEmail = {};
      pagados.forEach(function (p) { const e = String(p.email || '').toLowerCase(); if (e && (!ultimaCompraPorEmail[e] || p.created_at > ultimaCompraPorEmail[e])) ultimaCompraPorEmail[e] = p.created_at; });
      let recuperados = 0; const lista = [];
      (Array.isArray(carritos) ? carritos : []).forEach(function (c) {
        const compro = (c.pedido_id && idsPagados.has(String(c.pedido_id))) || (c.email && ultimaCompraPorEmail[String(c.email).toLowerCase()] && ultimaCompraPorEmail[String(c.email).toLowerCase()] > c.creado_at);
        if (compro) { recuperados++; return; }
        lista.push({ id: c.carrito_id, etapa: c.estado === 'en_pago' ? 'en_pago' : 'agrego', email: c.email || '', nombre: c.nombre || '', telefono: c.telefono || '',
          items: Array.isArray(c.items) ? c.items : [], total_centavos: c.total_centavos || 0, creado_at: c.creado_at, actualizado_at: c.actualizado_at, contactado_at: c.contactado_at || null });
      });
      const conContacto = lista.filter(function (c) { return c.email || c.telefono; }).length;
      return res.status(200).json({ ok: true, horas: h, resumen: { abandonados: lista.length, con_contacto: conContacto, sin_contacto: lista.length - conContacto,
        en_pago: lista.filter(function (c) { return c.etapa === 'en_pago'; }).length, solo_agrego: lista.filter(function (c) { return c.etapa === 'agrego'; }).length,
        valor_centavos: lista.reduce(function (s, c) { return s + c.total_centavos; }, 0), recuperados: recuperados }, carritos: lista.slice(0, 300) });
    }

    if (action === 'marcarCarritoContactado' && req.method === 'POST') {
      if (!(await _adminAutorizado(req, res))) return;
      const id = String((req.body || {}).carrito_id || '').trim();
      if (!_CARRITO_ID_RE.test(id)) return res.status(400).json({ ok: false, error: 'carrito_id inválido' });
      const contactado = (req.body || {}).contactado !== false;
      const r = await fetch(SUPABASE_URL + '/rest/v1/carritos_tienda?carrito_id=eq.' + encodeURIComponent(id), { method: 'PATCH', headers: _headersSB({ 'Prefer': 'return=minimal' }), body: JSON.stringify({ contactado_at: contactado ? new Date().toISOString() : null }) });
      return res.status(200).json({ ok: r.ok });
    }

    if (action === 'eliminarCarrito' && req.method === 'POST') {
      if (!(await _adminAutorizado(req, res))) return;
      const id = String((req.body || {}).carrito_id || '').trim();
      if (!_CARRITO_ID_RE.test(id)) return res.status(400).json({ ok: false, error: 'carrito_id inválido' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/carritos_tienda?carrito_id=eq.' + encodeURIComponent(id), { method: 'DELETE', headers: _headersSB({ 'Prefer': 'return=minimal' }) });
      return res.status(200).json({ ok: r.ok });
    }

    // ── adminPing — las páginas de administración la usan para comprobar la clave (la guardia ya la verificó) ──
    if (action === 'adminPing') return res.status(200).json({ ok: true });

    // ── sb — reenvía una llamada a la base de datos (/rest/v1/...) CON la llave de servicio que vive solo aquí, en el servidor.
    // Es lo que permite que las páginas de administración YA NO lleven la llave dentro. Pide la clave de administración (guardia). ──
    if (action === 'sb') {
      const ruta = String(req.query.p || '');
      if (!/^\/rest\/v1\/[A-Za-z0-9_\-\/.]+(\?[^\r\n]*)?$/.test(ruta) || ruta.indexOf('..') >= 0) return res.status(400).json({ ok: false, error: 'ruta_no_permitida' });
      // Ninguna página necesita leer la clave de administración (ni sus intentos): se bloquea por si acaso.
      if (/^\/rest\/v1\/(admin_config|admin_intentos|rpc\/admin_verificar)(\/|\?|$)/.test(ruta)) return res.status(403).json({ ok: false, error: 'ruta_no_permitida' });
      if (!SUPABASE_SERVICE_KEY) return res.status(500).json({ ok: false, error: 'falta_llave_servidor', mensaje: 'Falta la variable SUPABASE_SERVICE_KEY en Vercel.' });
      const metodo = String(req.method || 'GET').toUpperCase();
      if (['GET', 'HEAD', 'POST', 'PATCH', 'DELETE'].indexOf(metodo) < 0) return res.status(405).json({ ok: false, error: 'metodo_no_permitido' });
      const h = req.headers || {};
      const cab = { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY };
      if (h['content-type']) cab['Content-Type'] = 'application/json';
      ['prefer', 'range', 'range-unit', 'accept-profile', 'content-profile'].forEach(function (k) { if (h[k]) cab[k] = String(h[k]).slice(0, 200); });
      let cuerpo;
      if (metodo !== 'GET' && metodo !== 'HEAD' && req.body != null && req.body !== '') cuerpo = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
      const r = await fetch(SUPABASE_URL + ruta, { method: metodo, headers: cab, body: cuerpo });
      const txt = await r.text();
      const hr = r.headers && typeof r.headers.get === 'function' ? r.headers : { get: function () { return null; } };
      res.setHeader('Content-Type', hr.get('content-type') || 'application/json');
      if (hr.get('content-range')) res.setHeader('Content-Range', hr.get('content-range'));
      return res.status(r.status).send(txt);
    }

    // ══ Organizadores ═════════════════════════════════════════════════
    // organizadorRegistrar — PÚBLICA. Guarda lo escrito como "pendiente" y manda un código al correo. Los datos solo pasan a ser
    // los oficiales cuando se verifica el código: así nadie puede cambiar los datos de otra persona escribiendo su correo.
    if (action === 'organizadorRegistrar' && req.method === 'POST') {
      const b = req.body || {};
      const email = _textoLimpio(b.email, 120).toLowerCase(), nombre = _textoLimpio(b.nombre, 80), organizacion = _textoLimpio(b.organizacion, 80), tel = _telGT8(b.telefono);
      const no = function (error, extra) { return res.status(200).json(Object.assign({ ok: false, error: error }, extra || {})); };
      if (!_ORG_EMAIL_RE.test(email)) return no('correo_invalido');
      if (nombre.length < 2) return no('nombre');
      if (!tel) return no('telefono');
      if (b.acepta !== true) return no('acepta');
      // Tope general: como mucho 100 registros nuevos por hora (contra quien quiera llenar la base o mandar correos a la fuerza).
      const rG = await fetch(SUPABASE_URL + '/rest/v1/organizadores?creado_at=gte.' + encodeURIComponent(new Date(Date.now() - 3600e3).toISOString()) + '&select=id&limit=101', { headers: _headersSB() });
      if (!rG.ok) return no('no_se_pudo_enviar');
      if ((((await rG.json().catch(() => [])) || []).length) > 100) return no('espera');
      const rE = await fetch(SUPABASE_URL + '/rest/v1/organizadores?email=eq.' + encodeURIComponent(email) + '&select=uid,otp_enviado_at,bloqueado&limit=1', { headers: _headersSB() });
      if (!rE.ok) return no('no_se_pudo_enviar');
      const ex = ((await rE.json().catch(() => [])) || [])[0];
      if (ex && ex.bloqueado) return no('no_se_pudo_enviar');
      if (ex && ex.otp_enviado_at && Date.now() - Date.parse(ex.otp_enviado_at) < 60000) return no('espera', { espera: Math.ceil((60000 - (Date.now() - Date.parse(ex.otp_enviado_at))) / 1000) });
      const pend = { nombre_pend: nombre, telefono_pend: tel, organizacion_pend: organizacion || null, acepto_at: new Date().toISOString() };
      let uid;
      if (ex) {
        uid = ex.uid;
        await fetch(SUPABASE_URL + '/rest/v1/organizadores?uid=eq.' + encodeURIComponent(uid), { method: 'PATCH', headers: _headersSB({ 'Prefer': 'return=minimal' }), body: JSON.stringify(pend) });
      } else {
        uid = 'ORG-' + require('crypto').randomBytes(4).toString('hex');
        const rI = await fetch(SUPABASE_URL + '/rest/v1/organizadores', { method: 'POST', headers: _headersSB({ 'Prefer': 'return=minimal' }), body: JSON.stringify(Object.assign({ uid: uid, email: email }, pend)) });
        if (!rI.ok) return no('no_se_pudo_enviar');
      }
      const envio = await _enviarCodigoOrganizador(email, nombre);
      if (!envio.ok) return no('no_se_pudo_enviar');
      await fetch(SUPABASE_URL + '/rest/v1/organizadores?uid=eq.' + encodeURIComponent(uid), { method: 'PATCH', headers: _headersSB({ 'Prefer': 'return=minimal' }), body: JSON.stringify({ otp_enviado_at: new Date().toISOString(), otp_intentos: 0 }) });
      return res.status(200).json({ ok: true, espera: 60 });
    }

    // organizadorLogin — PÚBLICA. Para quien ya se registró. La respuesta es la misma exista o no el correo (no revela quién está registrado).
    if (action === 'organizadorLogin' && req.method === 'POST') {
      const email = _textoLimpio((req.body || {}).email, 120).toLowerCase();
      if (!_ORG_EMAIL_RE.test(email)) return res.status(200).json({ ok: false, error: 'correo_invalido' });
      const rE = await fetch(SUPABASE_URL + '/rest/v1/organizadores?email=eq.' + encodeURIComponent(email) + '&verificado_at=not.is.null&bloqueado=eq.false&select=uid,nombre,otp_enviado_at&limit=1', { headers: _headersSB() });
      const ex = rE.ok ? ((await rE.json().catch(() => [])) || [])[0] : null;
      if (!ex) return res.status(200).json({ ok: true, espera: 60 });
      if (ex.otp_enviado_at && Date.now() - Date.parse(ex.otp_enviado_at) < 60000) return res.status(200).json({ ok: false, error: 'espera' });
      const envio = await _enviarCodigoOrganizador(email, ex.nombre);
      if (!envio.ok) return res.status(200).json({ ok: false, error: 'no_se_pudo_enviar' });
      await fetch(SUPABASE_URL + '/rest/v1/organizadores?uid=eq.' + encodeURIComponent(ex.uid), { method: 'PATCH', headers: _headersSB({ 'Prefer': 'return=minimal' }), body: JSON.stringify({ otp_enviado_at: new Date().toISOString(), otp_intentos: 0 }) });
      return res.status(200).json({ ok: true, espera: 60 });
    }

    // organizadorVerificar — PÚBLICA. Máximo 5 intentos por código; con el código correcto devuelve la sesión firmada (30 días).
    if (action === 'organizadorVerificar' && req.method === 'POST') {
      const email = _textoLimpio((req.body || {}).email, 120).toLowerCase(), code = String((req.body || {}).code || '').replace(/\D/g, '');
      const mal = function (error) { return res.status(200).json({ ok: false, error: error }); };
      if (!_ORG_EMAIL_RE.test(email) || code.length !== 6) return mal('codigo_incorrecto');
      const rO = await fetch(SUPABASE_URL + '/rest/v1/organizadores?email=eq.' + encodeURIComponent(email) + '&select=*&limit=1', { headers: _headersSB() });
      const o = rO.ok ? ((await rO.json().catch(() => [])) || [])[0] : null;
      if (!o || o.bloqueado) return mal('codigo_incorrecto');
      if ((o.otp_intentos || 0) >= 5) return mal('demasiados_intentos');
      const rC = await fetch(SUPABASE_URL + '/rest/v1/otp_codes?email=eq.' + encodeURIComponent(email) + '&used=eq.false&expires_at=gte.' + encodeURIComponent(new Date().toISOString()) + '&select=id,code&order=created_at.desc&limit=1', { headers: _headersSB() });
      const otp = rC.ok ? ((await rC.json().catch(() => [])) || [])[0] : null;
      if (!otp) return mal('expirado');
      const a = Buffer.from(String(otp.code)), bb = Buffer.from(code);
      if (a.length !== bb.length || !require('crypto').timingSafeEqual(a, bb)) {
        await fetch(SUPABASE_URL + '/rest/v1/organizadores?uid=eq.' + encodeURIComponent(o.uid), { method: 'PATCH', headers: _headersSB({ 'Prefer': 'return=minimal' }), body: JSON.stringify({ otp_intentos: (o.otp_intentos || 0) + 1 }) });
        return mal('codigo_incorrecto');
      }
      await fetch(SUPABASE_URL + '/rest/v1/otp_codes?id=eq.' + encodeURIComponent(otp.id), { method: 'PATCH', headers: _headersSB({ 'Prefer': 'return=minimal' }), body: JSON.stringify({ used: true }) });
      const ahora = new Date().toISOString(); const upd = { ultimo_acceso: ahora, otp_intentos: 0 };
      let nombre = o.nombre, telefono = o.telefono, organizacion = o.organizacion;
      if (o.nombre_pend) { nombre = o.nombre_pend; telefono = o.telefono_pend; organizacion = o.organizacion_pend; Object.assign(upd, { nombre: nombre, telefono: telefono, organizacion: organizacion, nombre_pend: null, telefono_pend: null, organizacion_pend: null }); }
      if (!o.verificado_at) upd.verificado_at = ahora;
      await fetch(SUPABASE_URL + '/rest/v1/organizadores?uid=eq.' + encodeURIComponent(o.uid), { method: 'PATCH', headers: _headersSB({ 'Prefer': 'return=minimal' }), body: JSON.stringify(upd) });
      const t = _crearTokenOrganizador(o.uid, o.email, 30);
      return res.status(200).json({ ok: true, organizador: { uid: o.uid, email: o.email, nombre: nombre, telefono: telefono, organizacion: organizacion || '' }, token: t.token, exp: t.exp });
    }

    // getOrganizadoresAdmin — con clave. Lista de organizadores con cuántas cosas han enviado.
    if (action === 'getOrganizadoresAdmin') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/organizadores?select=uid,email,nombre,telefono,organizacion,verificado_at,bloqueado,creado_at,ultimo_acceso&order=creado_at.desc&limit=1000', { headers: _headersSB() });
      if (!r.ok) return res.status(200).json({ ok: false, error: 'No se pudo leer la tabla organizadores. ¿Ya corriste crear_organizadores.sql en Supabase?' });
      const lista = (await r.json().catch(() => [])) || [];
      const cuenta = { ev: {}, lu: {} };
      try { const ra = await fetch(SUPABASE_URL + '/rest/v1/actividades?uid_creador=like.ORG-*&select=uid_creador&limit=5000', { headers: _headersSB() }); if (ra.ok) ((await ra.json().catch(() => [])) || []).forEach(function (x) { cuenta.ev[x.uid_creador] = (cuenta.ev[x.uid_creador] || 0) + 1; }); } catch (e) {}
      try { const rl = await fetch(SUPABASE_URL + '/rest/v1/lugares?enviado_por_uid=not.is.null&select=enviado_por_uid&limit=5000', { headers: _headersSB() }); if (rl.ok) ((await rl.json().catch(() => [])) || []).forEach(function (x) { cuenta.lu[x.enviado_por_uid] = (cuenta.lu[x.enviado_por_uid] || 0) + 1; }); } catch (e) {}
      const filas = lista.map(function (o) { return Object.assign({}, o, { eventos: cuenta.ev[o.uid] || 0, lugares: cuenta.lu[o.uid] || 0 }); });
      return res.status(200).json({ ok: true, resumen: { total: filas.length, verificados: filas.filter(function (o) { return o.verificado_at; }).length, bloqueados: filas.filter(function (o) { return o.bloqueado; }).length }, organizadores: filas });
    }

    // bloquearOrganizador — con clave. Un organizador bloqueado ya no puede publicar (su sesión deja de valer al instante).
    if (action === 'bloquearOrganizador' && req.method === 'POST') {
      const uid = String((req.body || {}).uid || '');
      if (!/^ORG-[a-f0-9]{8}$/.test(uid)) return res.status(400).json({ ok: false, error: 'uid inválido' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/organizadores?uid=eq.' + encodeURIComponent(uid), { method: 'PATCH', headers: _headersSB({ 'Prefer': 'return=minimal' }), body: JSON.stringify({ bloqueado: (req.body || {}).bloqueado !== false }) });
      return res.status(200).json({ ok: r.ok });
    }

    // ── enviarRecordatorioFoto (2 oct) — correo para que el dueño agregue la
    // foto de su mascota. Primero por Wix directo; si falla, por Apps Script. ──
    if (action === 'enviarRecordatorioFoto' && req.method === 'POST') {
      const uid = String((req.body || {}).uid || '').trim();
      if (!uid) return res.status(400).json({ ok: false, error: 'Falta uid' });
      return res.status(200).json(await _enviarRecordatorioFotoUid(uid));
    }

    // ── Recordatorios de foto EN LOTE (piden la clave de administración) ──
    if (action === 'getResumenSinFoto') {
      if (!(await _adminAutorizado(req, res))) return;
      const est = await _estadoSinFotoMK();
      if (!est) return res.status(200).json({ ok: false, error: 'No se pudieron leer las mascotas.' });
      const correosListos = new Set(est.lista.filter(function (m) { return m.estado === 'listo'; }).map(function (m) { return String(m.email).toLowerCase(); })).size;
      return res.status(200).json({ ok: true, total: est.lista.length, listos: est.conteo.listo, correos_listos: correosListos, por_estado: est.conteo, lista: est.lista.slice(0, 300) });
    }

    if (action === 'enviarLoteRecordatoriosFoto' && req.method === 'POST') {
      if (!(await _adminAutorizado(req, res))) return;
      const b = req.body || {};
      const limite = Math.max(1, Math.min(_LOTE_RECORDATORIOS_FOTO_MAX, parseInt(b.limite, 10) || _LOTE_RECORDATORIOS_FOTO_DEFECTO));   // dueños (correos) por tanda
      const excluir = new Set((Array.isArray(b.excluir) ? b.excluir : []).slice(0, 500).map(function (u) { return String(u).toLowerCase(); }));
      const est = await _estadoSinFotoMK();
      if (!est) return res.status(200).json({ ok: false, error: 'No se pudieron leer las mascotas.' });
      const candidatas = est.lista.filter(function (m) { return m.estado === 'listo' && !excluir.has(String(m.uid).toLowerCase()); });
      // Un correo por DUEÑO: se agrupan las mascotas por correo, en el orden en que aparecen.
      const grupos = [], posicion = {};
      candidatas.forEach(function (m) { const k = String(m.email).toLowerCase(); if (posicion[k] === undefined) { posicion[k] = grupos.length; grupos.push({ email: m.email, mascotas: [] }); } grupos[posicion[k]].mascotas.push(m); });
      const lote = grupos.slice(0, limite);
      const detalle = []; let enviados = 0, errores = 0, saltados = 0, mascotas = 0, conResto = 0; const fallidos = [];
      for (const gr of lote) {
        const r = await _enviarRecordatorioFotoDueno(gr.email, gr.mascotas.map(function (m) { return { uid: m.uid, nombre: m.nombre, dueno: m.dueno }; }));
        const etiqueta = _unirNombresFoto(gr.mascotas.map(function (m) { return m.nombre; }));
        if (r.ok) {
          enviados++; mascotas += r.enviadas.length; if (r.resto > 0) conResto++; detalle.push({ nombre: etiqueta, email: gr.email, ok: true, via: r.via, mascotas: r.enviadas.length });
          // Si por el respaldo salió el correo de unas mascotas y de otras no: las que no salieron se cuentan como error y se excluyen de las tandas siguientes (no se reintentan en círculo)
          if (r.falladas && r.falladas.length) { errores++; r.falladas.forEach(function (u) { fallidos.push(u); }); detalle.push({ nombre: _unirNombresFoto(gr.mascotas.filter(function (m) { return r.falladas.indexOf(m.uid) >= 0; }).map(function (m) { return m.nombre; })), email: gr.email, ok: false, error: 'El respaldo no pudo mandar el correo de estas mascotas.' }); }
        }
        else if (r.limite) { saltados++; detalle.push({ nombre: etiqueta, email: gr.email, ok: false, saltada: true, error: r.error }); }
        else { errores++; gr.mascotas.forEach(function (m) { fallidos.push(m.uid); }); detalle.push({ nombre: etiqueta, email: gr.email, ok: false, error: String(r.error || '').slice(0, 160) }); }
      }
      return res.status(200).json({ ok: true, enviados: enviados, mascotas: mascotas, errores: errores, saltados: saltados, fallidos: fallidos, detalle: detalle, restantes: Math.max(0, grupos.length - lote.length) + conResto });
    }

    // ── enviarMensajeDirectoAdmin (18 sep) — el Admin le manda un
    // mensaje puntual a UNA mascota específica, directo a su buzón
    // de Mensajes (misma tabla que usa el resto de la app). ────────
    if (action === 'enviarMensajeDirectoAdmin' && req.method === 'POST') {
      const { uid, mensaje } = req.body || {};
      if (!uid || !mensaje) return res.status(400).json({ ok: false, error: 'Falta uid o mensaje' });
      const rMsg = await fetch(SUPABASE_URL + '/rest/v1/conversaciones', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ uid_emisor: 'PETMI-OFICIAL', uid_receptor: uid, mensaje: mensaje, leido: false })
      });
      if (!rMsg.ok) {
        const errTxt = await rMsg.text().catch(() => '');
        console.error('enviarMensajeDirectoAdmin error:', rMsg.status, errTxt);
        return res.status(200).json({ ok: false, error: 'No se pudo guardar el mensaje.' });
      }
      return res.status(200).json({ ok: true });
    }

    // ── getRuletaWazuGiros (Admin) ──────────────────────────────
    // ── getProximoCuidado (21 sep) — calcula cuál es el recordatorio
    // de salud más próximo para UNA mascota (para mostrarlo en la
    // tarjeta de "Mis mascotas" del nuevo home). Misma lógica de
    // reglas/registros que ya usa RecordatoriosSalud.gs para los
    // correos — aquí solo se expone como consulta, sin mandar nada.
    if (action === 'getProximoCuidado') {
      try {
        const uid = req.query.uid || '';
        if (!uid) return res.status(200).json({ ok: false, error: 'Falta uid' });

        const [rMasc, rReglas, rRegistros] = await Promise.all([
          fetch(SUPABASE_URL + '/rest/v1/mascotas?uid=eq.' + encodeURIComponent(uid) + '&select=uid,especie,tipo_pelo,fecha&limit=1', { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }),
          fetch(SUPABASE_URL + '/rest/v1/reglas_salud?activo=eq.true&select=*', { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }),
          fetch(SUPABASE_URL + '/rest/v1/registros_salud?uid_mascota=eq.' + encodeURIComponent(uid) + '&select=nombre_especifico,fecha_aplicacion&order=fecha_aplicacion.desc', { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } })
        ]);
        const mascotaRows = await rMasc.json();
        const reglas = await rReglas.json();
        const registros = await rRegistros.json();
        const m = mascotaRows && mascotaRows[0];
        if (!m) return res.status(200).json({ ok: false, error: 'Mascota no encontrada' });

        const ultimoPorRegla = {};
        (registros || []).forEach(r => { if (!ultimoPorRegla[r.nombre_especifico]) ultimoPorRegla[r.nombre_especifico] = r.fecha_aplicacion; });

        const edad = (() => {
          if (!m.fecha) return null;
          const f = new Date(m.fecha);
          if (isNaN(f)) return null;
          const h = new Date();
          return (h.getFullYear() - f.getFullYear()) * 12 + (h.getMonth() - f.getMonth());
        })();

        let proximo = null;
        (reglas || []).forEach(regla => {
          const especieOk = regla.especie === 'Todos' || regla.especie === m.especie;
          const peloOk = !regla.tipo_pelo || regla.tipo_pelo === m.tipo_pelo;
          const edadMinOk = regla.edad_min_meses == null || edad == null || edad >= regla.edad_min_meses;
          const edadMaxOk = regla.edad_max_meses == null || edad == null || edad <= regla.edad_max_meses;
          if (!(especieOk && peloOk && edadMinOk && edadMaxOk)) return;

          const ultimaFecha = ultimoPorRegla[regla.id] || ultimoPorRegla[regla.nombre];
          if (!ultimaFecha) return;

          const vence = new Date(ultimaFecha);
          vence.setDate(vence.getDate() + Math.round((regla.frecuencia_meses || 0) * 30));

          if (!proximo || vence < proximo.fechaObj) {
            proximo = { tipo: regla.nombre, fechaObj: vence, fecha: vence.toISOString().split('T')[0], vencido: vence < new Date() };
          }
        });

        if (!proximo) return res.status(200).json({ ok: true, tiene: false });
        return res.status(200).json({ ok: true, tiene: true, tipo: proximo.tipo, fecha: proximo.fecha, vencido: proximo.vencido });
      } catch (eProx) {
        console.error('getProximoCuidado error:', eProx.message);
        return res.status(200).json({ ok: false, error: 'Error consultando recordatorios' });
      }
    }

    if (action === 'getRuletaWazuGiros') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/ruleta_wazu_giros?select=*&order=created_at.desc', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const giros = await r.json();
      return res.status(200).json({ ok: true, giros });
    }

    // ── marcarWazuContactado (Admin) ─────────────────────────────
    if (action === 'marcarWazuContactado' && req.method === 'POST') {
      const { id } = req.body || {};
      if (!id) return res.status(400).json({ ok: false, error: 'Falta id' });
      await fetch(SUPABASE_URL + '/rest/v1/ruleta_wazu_giros?id=eq.' + id, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ contactado: true })
      });
      return res.status(200).json({ ok: true });
    }


    if (action === 'verificarOTPVotoConcurso' && req.method === 'POST') {
      const { email, code } = req.body;
      if (!email || !code) return res.status(200).json({ ok: false });
      const emailL = email.trim().toLowerCase();
      const now = new Date().toISOString();

      const r = await fetch(
        SUPABASE_URL + '/rest/v1/otp_codes?email=ilike.' + encodeURIComponent(emailL) +
        '&code=eq.' + encodeURIComponent(code.trim()) +
        '&used=eq.false&expires_at=gte.' + encodeURIComponent(now) +
        '&select=id&order=created_at.desc&limit=1',
        { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
      );
      const rows = await r.json();
      if (!rows || !rows.length) {
        return res.status(200).json({ ok: false, msg: 'Código incorrecto o expirado' });
      }

      await fetch(SUPABASE_URL + '/rest/v1/otp_codes?id=eq.' + rows[0].id, {
        method: 'PATCH',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json', 'Prefer': 'return=minimal' },
        body: JSON.stringify({ used: true })
      });

      return res.status(200).json({ ok: true });
    }

    // ── sortearGanadorConcurso (admin) — sortea al azar entre el TOP 5
    // mas votados. Igual que el sorteo de la quiniela: la primera vez que
    // se llama, elige y GUARDA el resultado (on_conflict + ignore-duplicates
    // evita que 2 clics casi simultaneos elijan ganadores distintos); las
    // siguientes veces devuelve siempre el mismo resultado ya guardado.
    if (action === 'sortearGanadorConcurso' && req.method === 'POST') {
      const { concurso } = req.body;
      if (!concurso) return res.status(200).json({ ok: false, error: 'Falta concurso' });
      const claveConfig = 'concurso_' + concurso + '_ganador';

      const rConf = await fetch(SUPABASE_URL + '/rest/v1/config?clave=eq.' + encodeURIComponent(claveConfig) + '&select=valor', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const confRows = await rConf.json();
      if (Array.isArray(confRows) && confRows.length && confRows[0].valor) {
        const rGanador = await fetch(SUPABASE_URL + '/rest/v1/concurso_entradas?id=eq.' + encodeURIComponent(confRows[0].valor) + '&select=*', {
          headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
        });
        const ganadorRows = await rGanador.json();
        return res.status(200).json({ ok: true, ya_sorteado: true, ganador: (ganadorRows && ganadorRows[0]) || null });
      }

      const rTop = await fetch(
        SUPABASE_URL + '/rest/v1/concurso_entradas?concurso=eq.' + encodeURIComponent(concurso) + '&activo=eq.true&select=*&order=votos.desc&limit=5',
        { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
      );
      const top5 = await rTop.json();
      if (!Array.isArray(top5) || !top5.length) return res.status(200).json({ ok: false, error: 'No hay participantes activos en este concurso' });

      const elegido = top5[Math.floor(Math.random() * top5.length)];

      await fetch(SUPABASE_URL + '/rest/v1/config?on_conflict=clave', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'resolution=ignore-duplicates,return=minimal' },
        body: JSON.stringify({ clave: claveConfig, valor: elegido.id })
      });

      // Releer el config para devolver siempre el que realmente quedo
      // guardado (por si 2 llamadas casi simultaneas compitieron)
      const rFinal = await fetch(SUPABASE_URL + '/rest/v1/config?clave=eq.' + encodeURIComponent(claveConfig) + '&select=valor', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const finalRows = await rFinal.json();
      const idFinal = (Array.isArray(finalRows) && finalRows[0] && finalRows[0].valor) || elegido.id;
      const ganadorFinal = top5.find(e => e.id === idFinal) || elegido;

      return res.status(200).json({ ok: true, ya_sorteado: false, ganador: ganadorFinal, candidatos: top5 });
    }

    // ── getLeadsConcursoAdmin (admin — para armar la campaña despues) ──
    if (action === 'getLeadsConcursoAdmin') {
      const concurso = req.query.concurso || '';
      let url = SUPABASE_URL + '/rest/v1/concurso_leads?acepta_ofertas=eq.true&select=email,created_at';
      if (concurso) url += '&concurso=eq.' + encodeURIComponent(concurso);
      const r = await fetch(url, { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } });
      const leads = await r.json();
      const emails = (Array.isArray(leads) ? leads : []).map(l => l.email);
      if (!emails.length) return res.status(200).json({ yaRegistrados: [], nuevos: [] });

      const rMasc = await fetch(
        SUPABASE_URL + '/rest/v1/mascotas?email=in.(' + emails.map(e => '"' + e + '"').join(',') + ')&select=email,dueno',
        { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
      );
      const mascData = await rMasc.json();
      const emailsRegistrados = new Set((Array.isArray(mascData) ? mascData : []).map(m => m.email));
      const duenoPorEmail = {};
      (Array.isArray(mascData) ? mascData : []).forEach(m => { if (!duenoPorEmail[m.email]) duenoPorEmail[m.email] = m.dueno || ''; });

      const yaRegistrados = emails.filter(e => emailsRegistrados.has(e)).map(e => ({ email: e, dueno: duenoPorEmail[e] || '' }));
      const nuevos = emails.filter(e => !emailsRegistrados.has(e));

      return res.status(200).json({ yaRegistrados, nuevos });
    }

    // ── getImpacto ────────────────────────────────────────────
    if (action === 'getImpacto') {
      const [rMascotas, rAdopciones, rPerdidos, rRecuperados] = await Promise.all([
        // Total mascotas registradas
        fetch(SUPABASE_URL + '/rest/v1/mascotas?select=uid', {
          headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY, 'Prefer': 'count=exact', 'Range': '0-0' }
        }),
        // Adopciones publicadas (activas)
        fetch(SUPABASE_URL + '/rest/v1/actividades?tipo=eq.adopcion&select=id', {
          headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY, 'Prefer': 'count=exact', 'Range': '0-0' }
        }),
        // Mascotas perdidas activas
        fetch(SUPABASE_URL + '/rest/v1/actividades?tipo=eq.perdido&activo=eq.true&select=id', {
          headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY, 'Prefer': 'count=exact', 'Range': '0-0' }
        }),
        // Mascotas recuperadas (perdidas eliminadas = aparecieron)
        fetch(SUPABASE_URL + '/rest/v1/actividades?tipo=eq.perdido&activo=eq.false&select=id', {
          headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY, 'Prefer': 'count=exact', 'Range': '0-0' }
        })
      ]);

      const parseCount = (r) => {
        const cr = r.headers.get('content-range');
        return cr ? parseInt(cr.split('/')[1] || '0') : 0;
      };

      // Donaciones — valor manual controlado desde admin
      const rDonaciones = await fetch(SUPABASE_URL + '/rest/v1/config?clave=eq.donaciones_total&select=valor', {
        headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY }
      });
      const donData = await rDonaciones.json();
      const donaciones = donData && donData[0] ? donData[0].valor : '0';

      return res.status(200).json({
        mascotas:    parseCount(rMascotas),
        adopciones:  parseCount(rAdopciones),
        perdidos:    parseCount(rPerdidos),
        recuperados: parseCount(rRecuperados),
        donaciones:  donaciones
      });
    }

    // ── getPromos ─────────────────────────────────────────────
    if (action === 'getPromos') {
      const nivel = req.query.nivel || 'basico'; // basico | premium
      // Traer promos activas y no expiradas
      const ahora = new Date().toISOString();
      let url = SUPABASE_URL + '/rest/v1/promos?activo=eq.true'
        + '&or=(fecha_fin.is.null,fecha_fin.gte.' + ahora + ')'
        + '&order=nivel.asc,created_at.desc';
      const r = await fetch(url, {
        headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY }
      });
      const data = await r.json();
      // Si es basico, filtrar solo basicas. Si es premium, devolver todas
      // Devolver todas — el frontend filtra por tab y controla el canje
      const promos = Array.isArray(data) ? data : [];
      return res.status(200).json({ promos });
    }

    // ── createPromo (admin) ───────────────────────────────────
    if (action === 'createPromo' && req.method === 'POST') {
      const { titulo, descripcion, aliado, nivel, codigo, descuento, imagen, fecha_fin, especie, zona } = req.body;
      if (!titulo || !aliado) return res.status(200).json({ ok: false, error: 'Faltan campos' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/promos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=representation' },
        body: JSON.stringify({ titulo, descripcion, aliado, nivel: nivel||'basico', codigo, descuento, imagen, fecha_fin: fecha_fin||null, especie: especie||'todos', zona: zona||'todos', activo: true })
      });
      const data = await r.json();
      return res.status(200).json({ ok: r.ok, id: data[0]?.id });
    }

    // ── updatePromo (admin) ───────────────────────────────────
    if (action === 'updatePromo' && req.method === 'POST') {
      const { id, ...fields } = req.body;
      if (!id) return res.status(200).json({ ok: false, error: 'id requerido' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/promos?id=eq.' + encodeURIComponent(id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify(fields)
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── deletePromo (admin) ───────────────────────────────────
    if (action === 'deletePromo' && req.method === 'POST') {
      const { id } = req.body;
      const r = await fetch(SUPABASE_URL + '/rest/v1/promos?id=eq.' + encodeURIComponent(id), {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── activarPremium (admin) ───────────────────────────────
    if (action === 'activarPremium' && req.method === 'POST') {
      const { uid, meses } = req.body;
      if (!uid) return res.status(200).json({ ok: false, error: 'uid requerido' });
      const hoy = new Date();
      hoy.setMonth(hoy.getMonth() + (meses || 12));
      const hasta = hoy.toISOString().split('T')[0];
      const r = await fetch(SUPABASE_URL + '/rest/v1/mascotas?uid=eq.' + encodeURIComponent(uid), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ premium: true, premium_hasta: hasta })
      });
      return res.status(200).json({ ok: r.ok, premium_hasta: hasta });
    }

    // ── desactivarPremium (admin) ─────────────────────────────
    if (action === 'desactivarPremium' && req.method === 'POST') {
      const { uid } = req.body;
      if (!uid) return res.status(200).json({ ok: false, error: 'uid requerido' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/mascotas?uid=eq.' + encodeURIComponent(uid), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ premium: false, premium_hasta: null })
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── activarPremiumGratis — 3 meses por perfil completo ───
    if (action === 'activarPremiumGratis' && req.method === 'POST') {
      const { uid } = req.body;
      if (!uid) return res.status(200).json({ ok: false, error: 'uid requerido' });
      // Verificar que no tenga ya premium activo
      const check = await fetch(SUPABASE_URL + '/rest/v1/mascotas?uid=eq.' + encodeURIComponent(uid) + '&select=premium,premium_hasta', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const data = await check.json();
      if (data[0]?.premium) return res.status(200).json({ ok: false, error: 'ya tiene premium' });
      const hasta = new Date();
      hasta.setMonth(hasta.getMonth() + 3);
      const hastaStr = hasta.toISOString().split('T')[0];
      const r = await fetch(SUPABASE_URL + '/rest/v1/mascotas?uid=eq.' + encodeURIComponent(uid), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ premium: true, premium_hasta: hastaStr })
      });
      return res.status(200).json({ ok: r.ok, premium_hasta: hastaStr, meses: 3 });
    }

    // ── addMensajePublico ─────────────────────────────────────
    // Guarda mensaje publico directamente en Supabase (para angelitos/cumpleanos)
    if (action === 'addMensajePublico' && req.method === 'POST') {
      const { uid: uidRaw, autor, mensaje, nombreMascota } = req.body;
      const uid = (uidRaw || '').toUpperCase();
      if (!uid || !autor || !mensaje) return res.status(200).json({ ok: false, error: 'Faltan campos' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/mensajes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ uid_mascota: uid, autor, mensaje, nombre_mascota: nombreMascota || '' })
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── publicarMensaje ────────────────────────────────────────
    // NUEVO: faltaba este handler. galeria.html (botón "🎉 Felicitar" /
    // "🌈 mensaje de apoyo") llama a esta acción con un payload distinto
    // (uid_destinatario, email_emisor) al de addMensajePublico — antes
    // caía sin manejador y el frontend igual mostraba "✅ Mensaje enviado"
    // aunque nunca se guardaba nada. Guarda en la MISMA tabla "mensajes"
    // que usa perfil.html/p.html, resolviendo el nombre del emisor a
    // partir de su email (la galería no le pide que escriba su nombre).
    if (action === 'publicarMensaje' && req.method === 'POST') {
      const { uid_destinatario, email_emisor, mensaje, tipo } = req.body;
      const uid = (uid_destinatario || '').toUpperCase();
      if (!uid || !mensaje) return res.status(200).json({ ok: false, error: 'Faltan campos' });

      let autor = email_emisor || 'Alguien';
      let nombreMascota = '';
      try {
        const rEmisor = await fetch(
          SUPABASE_URL + '/rest/v1/mascotas?email=eq.' + encodeURIComponent((email_emisor || '').toLowerCase()) + '&select=dueno&limit=1',
          { headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY } }
        );
        const rowsEmisor = await rEmisor.json();
        if (rowsEmisor && rowsEmisor[0] && rowsEmisor[0].dueno) autor = rowsEmisor[0].dueno;
      } catch (e) { /* si falla, usamos el email tal cual */ }
      try {
        const rDest = await fetch(
          SUPABASE_URL + '/rest/v1/mascotas?uid=eq.' + encodeURIComponent(uid) + '&select=nombre&limit=1',
          { headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY } }
        );
        const rowsDest = await rDest.json();
        if (rowsDest && rowsDest[0] && rowsDest[0].nombre) nombreMascota = rowsDest[0].nombre;
      } catch (e) { /* no bloquea el envío si falla */ }

      const r = await fetch(SUPABASE_URL + '/rest/v1/mensajes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ uid_mascota: uid, autor, mensaje, nombre_mascota: nombreMascota })
      });
      if (!r.ok) {
        const errText = await r.text().catch(() => '');
        console.error('publicarMensaje insert failed:', r.status, errText);
      }
      return res.status(200).json({ ok: r.ok });
    }

    if (action === 'deleteMascota' && req.method === 'POST') {
      const { uid } = req.body;
      if (!uid) return res.status(200).json({ ok: false, error: 'Falta uid' });
      // Use service role to bypass RLS
      const r = await fetch(SUPABASE_URL + '/rest/v1/mascotas?uid=eq.' + encodeURIComponent(uid.toUpperCase()), {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' }
      });
      return res.status(200).json({ ok: r.ok, status: r.status });
    }

    // ── pausarPublicacion ──────────────────────────────────────
    if (action === 'pausarPublicacion' && req.method === 'POST') {
      const { id, pausado, pausado_razon } = req.body;
      if (!id) return res.status(200).json({ ok: false });
      const r = await fetch(SUPABASE_URL + '/rest/v1/actividades?id=eq.' + encodeURIComponent(id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ pausado: pausado === true, pausado_razon: pausado_razon || null })
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── getAfiliados ───────────────────────────────────────────
    if (action === 'getAfiliados') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/actividades?es_afiliado=eq.true&select=id,afiliado_email,afiliado_plan,afiliado_vence,afiliado_periodo,titulo,descripcion,tipo,activo,pausado,pausado_razon,created_at&order=created_at.desc', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      return res.status(200).json({ afiliados: await r.json() });
    }

    // ── verSorteoGanadores (admin) ────────────────────────────
    // Revela quiénes son los 2 ganadores del sorteo, con su nombre
    // de dueño para que sea fácil identificarlos.
    if (action === 'verSorteoGanadores') {
      const rConf = await fetch(
        SUPABASE_URL + '/rest/v1/config?clave=eq.sorteo_ganadores&select=valor',
        { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
      );
      const confRows = await rConf.json();
      if (!Array.isArray(confRows) || !confRows.length || !confRows[0].valor) {
        return res.status(200).json({ ok: true, sorteado: false, ganadores: [] });
      }
      const emails = confRows[0].valor.split(',').map(e => e.trim().toLowerCase()).filter(Boolean);

      const rDuenos = await fetch(
        SUPABASE_URL + '/rest/v1/mascotas?email=in.(' + emails.map(e => '"' + e + '"').join(',') + ')&select=email,dueno,nombre',
        { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
      );
      const duenosRows = await rDuenos.json();
      const porEmail = {};
      (Array.isArray(duenosRows) ? duenosRows : []).forEach(m => {
        if (!porEmail[m.email]) porEmail[m.email] = { dueno: m.dueno, mascotas: [] };
        porEmail[m.email].mascotas.push(m.nombre);
      });

      // Ver si ya giraron y reclamaron
      const rGiros = await fetch(
        SUPABASE_URL + '/rest/v1/wc_sorteo?email=in.(' + emails.map(e => '"' + e + '"').join(',') + ')&select=email,resultado,created_at',
        { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
      );
      const girosRows = await rGiros.json();
      const giroPorEmail = {};
      (Array.isArray(girosRows) ? girosRows : []).forEach(g => { giroPorEmail[g.email] = g; });

      const ganadores = emails.map(em => ({
        email: em,
        dueno: (porEmail[em] && porEmail[em].dueno) || '(sin encontrar)',
        mascotas: (porEmail[em] && porEmail[em].mascotas) || [],
        yaGiro: !!giroPorEmail[em],
        fechaGiro: giroPorEmail[em] ? giroPorEmail[em].created_at : null
      }));

      return res.status(200).json({ ok: true, sorteado: true, ganadores });
    }

    // ── getSinonimosRaza (admin) ────────────────────────────────
    if (action === 'getSinonimosRaza') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/raza_sinonimos?select=*&order=raza_canonica.asc', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const data = await r.json();
      return res.status(200).json({ sinonimos: Array.isArray(data) ? data : [] });
    }

    // ── guardarSinonimoRaza (crear o actualizar — variante es única) ──
    if (action === 'guardarSinonimoRaza' && req.method === 'POST') {
      const { raza_variante, raza_canonica } = req.body;
      if (!raza_variante || !raza_canonica) return res.status(200).json({ ok: false, error: 'Faltan campos' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/raza_sinonimos?on_conflict=raza_variante', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ raza_variante, raza_canonica })
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── eliminarSinonimoRaza (admin) ─────────────────────────────
    if (action === 'eliminarSinonimoRaza' && req.method === 'POST') {
      const { raza_variante } = req.body;
      if (!raza_variante) return res.status(200).json({ ok: false });
      const r = await fetch(SUPABASE_URL + '/rest/v1/raza_sinonimos?raza_variante=eq.' + encodeURIComponent(raza_variante), {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── getProductosTienda (público) ────────────────────────────
    // ── getBlogPosts (últimos artículos del blog de Wix, vía RSS) ──
    // ── buscarContenido (buscador interno, sin IA — salud + lugares + blog) ──
    // ── getUsuariosNuncaVolvieron (admin) ────────────────────────
    if (action === 'getUsuariosNuncaVolvieron') {
      const [mascotasResp, enviosResp] = await Promise.all([
        fetch(SUPABASE_URL + '/rest/v1/mascotas?ultima_actividad=is.null&uid=neq.PETMI-OFICIAL&select=uid,nombre,email,dueno,whatsapp,angelito,created_at', {
          headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
        }),
        fetch(SUPABASE_URL + '/rest/v1/reactivacion_envios?select=email,semana,enviado_at', {
          headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
        })
      ]);
      const mascotas = await mascotasResp.json();
      const envios = await enviosResp.json();
      const enviosPorEmail = {};
      (Array.isArray(envios) ? envios : []).forEach(e => {
        const k = (e.email || '').toLowerCase();
        if (!enviosPorEmail[k]) enviosPorEmail[k] = [];
        enviosPorEmail[k].push(e.semana);
      });

      const familias = {};
      (Array.isArray(mascotas) ? mascotas : []).forEach(m => {
        if (m.angelito) return; // no incluir angelitos
        const k = (m.email || '').toLowerCase();
        if (!k) return;
        if (!familias[k]) familias[k] = { email: m.email, dueno: m.dueno || '', whatsapp: m.whatsapp || '', mascotas: [], primeraFecha: m.created_at };
        if (m.nombre) familias[k].mascotas.push(m.nombre);
        if (new Date(m.created_at) < new Date(familias[k].primeraFecha)) familias[k].primeraFecha = m.created_at;
      });

      const lista = Object.values(familias).map(f => {
        const semanasEnviadas = enviosPorEmail[f.email.toLowerCase()] || [];
        return {
          email: f.email, dueno: f.dueno, whatsapp: f.whatsapp,
          mascotas: f.mascotas.length ? f.mascotas.join(', ') : '(sin nombre)',
          registradoEl: f.primeraFecha,
          correosEnviados: semanasEnviadas.length,
          ultimaSemanaEnviada: semanasEnviadas.length ? Math.max(...semanasEnviadas) : null
        };
      }).sort((a, b) => new Date(b.registradoEl) - new Date(a.registradoEl));

      return res.status(200).json({ usuarios: lista });
    }

    if (action === 'buscarContenido') {
      const qOriginal = (req.query.q || '').toLowerCase().trim();
      if (!qOriginal || qOriginal.length < 2) return res.status(200).json({ salud: [], lugares: [], blog: [] });

      // Palabras vacías que no aportan al match (para no diluir la búsqueda)
      const stopwords = ['el','la','los','las','de','del','para','con','mi','tu','su','y','o','un','una','que','es','en','al','por','como','mejor','buen','buena'];
      const palabras = qOriginal.split(/\s+/).filter(w => (w.length >= 3 || /^\d+$/.test(w)) && stopwords.indexOf(w) === -1);
      // Si tras quitar stopwords no queda nada útil, usamos la frase completa tal cual
      const terminos = palabras.length ? palabras : [qOriginal];

      function puntaje(txt) {
        const t = (txt || '').toLowerCase();
        let score = 0;
        terminos.forEach(function(p) { if (t.indexOf(p) >= 0) score++; });
        return score;
      }
      function coincide(campos) {
        return puntaje(campos.join(' ')) > 0;
      }

      const [reglasResp, lugaresResp] = await Promise.all([
        fetch(SUPABASE_URL + '/rest/v1/reglas_salud?activo=eq.true&select=*', {
          headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
        }),
        fetch(SUPABASE_URL + '/rest/v1/lugares?activo=eq.true&select=*', {
          headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
        })
      ]);
      const reglas = await reglasResp.json();
      const lugares = await lugaresResp.json();

      const saludMatches = (Array.isArray(reglas) ? reglas : [])
        .map(r => ({ r, score: puntaje([r.nombre, r.descripcion, r.tip, r.tipo, r.especie].join(' ')) }))
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 8)
        .map(x => ({ tipo: 'salud', nombre: x.r.nombre, descripcion: x.r.descripcion || x.r.tip || '', especie: x.r.especie, link: '/salud.html' }));

      const lugaresMatches = (Array.isArray(lugares) ? lugares : [])
        .map(l => ({ l, score: puntaje([l.nombre, l.tipo, l.zona, l.direccion].join(' ')) }))
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 8)
        .map(x => ({ tipo: 'lugar', nombre: x.l.nombre, descripcion: (x.l.tipo || '') + (x.l.zona ? ' · Zona ' + x.l.zona : ''), link: '/lugares.html' }));

      let blogMatches = [];
      try {
        const rssResp = await fetch('https://www.revistapetmi.com/blog-feed.xml');
        const xml = await rssResp.text();
        function extraer(bloque, tag) {
          const m = bloque.match(new RegExp('<' + tag + '[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/' + tag + '>'));
          return m ? m[1].trim() : '';
        }
        const bloques = xml.split('<item>').slice(1);
        blogMatches = bloques
          .map(b => ({ title: extraer(b, 'title'), link: extraer(b, 'link'), desc: extraer(b, 'description').replace(/<[^>]+>/g, '') }))
          .map(p => ({ p, score: puntaje(p.title + ' ' + p.desc) }))
          .filter(x => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, 6)
          .map(x => ({ tipo: 'blog', nombre: x.p.title, descripcion: x.p.desc.substring(0, 140), link: x.p.link }));
      } catch (e) { /* si falla el blog, seguimos con lo demás */ }

      // Registrar la búsqueda (no bloqueante, no afecta la respuesta si falla)
      const totalResultados = saludMatches.length + lugaresMatches.length + blogMatches.length;
      fetch(SUPABASE_URL + '/rest/v1/busquedas_log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ query: qOriginal, email: (req.query.email || '').toLowerCase() || null, resultados: totalResultados })
      }).catch(() => {});

      // Fragmento destacado (sin costo de API) — el artículo de blog
      // con más coincidencias, resaltado como respuesta rápida.
      const destacado = blogMatches.length ? blogMatches[0] : null;

      return res.status(200).json({ salud: saludMatches, lugares: lugaresMatches, blog: blogMatches, destacado });
    }

    if (action === 'getBlogPosts') {
      try {
        const rssUrl = 'https://www.revistapetmi.com/blog-feed.xml';
        const rResp = await fetch(rssUrl);
        const xml = await rResp.text();

        function extraer(bloque, tag) {
          const m = bloque.match(new RegExp('<' + tag + '[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/' + tag + '>'));
          return m ? m[1].trim() : '';
        }

        const bloques = xml.split('<item>').slice(1).slice(0, 6);
        const posts = bloques.map(function(b) {
          const title = extraer(b, 'title');
          const link = extraer(b, 'link');
          const descRaw = extraer(b, 'description');
          const excerpt = descRaw.replace(/<[^>]+>/g, '').trim().substring(0, 160);
          const imgMatch = b.match(/<enclosure[^>]*url="([^"]+)"/) || b.match(/<media:content[^>]*url="([^"]+)"/) || b.match(/<img[^>]*src="([^"]+)"/);
          const image = imgMatch ? imgMatch[1] : '';
          const pubDate = extraer(b, 'pubDate');
          return { title, link, excerpt, image, pubDate };
        }).filter(function(p) { return p.title && p.link; });

        return res.status(200).json({ posts });
      } catch (e) {
        return res.status(200).json({ posts: [], error: e.message });
      }
    }

    // ── getAlimentosCatalogo (público — para buscar la foto de un alimento) ──
    if (action === 'getAlimentosCatalogo') {
      const [catResp, sinResp] = await Promise.all([
        fetch(SUPABASE_URL + '/rest/v1/alimentos_catalogo?select=*', {
          headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
        }),
        fetch(SUPABASE_URL + '/rest/v1/alimentos_sinonimos?select=*', {
          headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
        })
      ]);
      const data = await catResp.json();
      const sinonimos = await sinResp.json();
      return res.status(200).json({ alimentos: Array.isArray(data) ? data : [], sinonimos: Array.isArray(sinonimos) ? sinonimos : [] });
    }

    // ── getAlimentosUsadosAdmin (lista de alimentos distintos que la gente usa, para poder catalogarlos) ──
    if (action === 'getAlimentosUsadosAdmin') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/mascotas?alimento=not.is.null&select=alimento,especie&uid=neq.PETMI-OFICIAL', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const data = await r.json();
      const rows = Array.isArray(data) ? data : [];
      const conteo = {};
      rows.forEach(m => {
        const nombre = (m.alimento || '').trim();
        const especie = m.especie || 'Sin especie';
        if (!nombre) return;
        const clave = nombre + '||' + especie;
        if (!conteo[clave]) conteo[clave] = { nombre, especie, veces: 0 };
        conteo[clave].veces++;
      });
      const catalogoResp = await fetch(SUPABASE_URL + '/rest/v1/alimentos_catalogo?select=nombre,especie,foto', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const catalogo = await catalogoResp.json();
      const fotosPorClave = {};
      (Array.isArray(catalogo) ? catalogo : []).forEach(c => { fotosPorClave[c.nombre + '||' + (c.especie||'Todos')] = c.foto; });

      const sinResp = await fetch(SUPABASE_URL + '/rest/v1/alimentos_sinonimos?select=*', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const sinonimosData = await sinResp.json();
      const sinonimos = Array.isArray(sinonimosData) ? sinonimosData : [];

      function buscarFoto(nombre, especie) {
        // 1. Coincidencia directa en el catálogo (misma especie)
        if (fotosPorClave[nombre + '||' + especie]) return fotosPorClave[nombre + '||' + especie];
        // 2. Vía sinónimo — resuelto hacia el nombre canónico, en cualquier especie que tenga foto
        const sin = sinonimos.find(s => s.variante === nombre);
        if (sin) {
          const directo = fotosPorClave[sin.alimento_canonico + '||' + especie];
          if (directo) return directo;
          const cualquierEspecie = Object.keys(fotosPorClave).find(k => k.startsWith(sin.alimento_canonico + '||') && fotosPorClave[k]);
          if (cualquierEspecie) return fotosPorClave[cualquierEspecie];
        }
        return null;
      }

      const lista = Object.values(conteo).map(x => {
        const foto = buscarFoto(x.nombre, x.especie);
        return { nombre: x.nombre, especie: x.especie, veces: x.veces, tieneFoto: !!foto, foto: foto || null };
      }).sort((a, b) => b.veces - a.veces);

      return res.status(200).json({ alimentos: lista });
    }

    // ── guardarAlimentoCatalogo (admin) ──────────────────────────
    if (action === 'guardarAlimentoCatalogo' && req.method === 'POST') {
      const { nombre, foto, especie } = req.body;
      if (!nombre) return res.status(200).json({ ok: false, error: 'Falta nombre' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/alimentos_catalogo?on_conflict=nombre,especie', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ nombre, foto: foto || null, especie: especie || 'Todos' })
      });
      if (!r.ok) {
        const errTxt = await r.text().catch(() => '');
        return res.status(200).json({ ok: false, error: errTxt });
      }
      return res.status(200).json({ ok: true });
    }

    // ── registrarPedido (guarda el pedido cuando alguien toca "Pedir por WhatsApp") ──
    if (action === 'registrarPedido' && req.method === 'POST') {
      const { uid_mascota, nombre_mascota, email, producto, origen } = req.body;
      if (!producto) return res.status(200).json({ ok: false });
      const r = await fetch(SUPABASE_URL + '/rest/v1/tienda_pedidos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ uid_mascota: uid_mascota || null, nombre_mascota: nombre_mascota || '', email: email || '', producto, origen: origen || 'tienda' })
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── getPedidosTienda (admin) ────────────────────────────────
    if (action === 'getPedidosTienda') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/tienda_pedidos?select=*&order=created_at.desc', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const data = await r.json();
      return res.status(200).json({ pedidos: Array.isArray(data) ? data : [] });
    }

    // ── actualizarPedido (admin — marcar atendido) ──────────────
    if (action === 'actualizarPedido' && req.method === 'POST') {
      const { id, estado } = req.body;
      if (!id) return res.status(200).json({ ok: false });
      const r = await fetch(SUPABASE_URL + '/rest/v1/tienda_pedidos?id=eq.' + encodeURIComponent(id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ estado })
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── getSinonimosAlimento (admin) ────────────────────────────
    if (action === 'getSinonimosAlimento') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/alimentos_sinonimos?select=*&order=alimento_canonico.asc', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const data = await r.json();
      return res.status(200).json({ sinonimos: Array.isArray(data) ? data : [] });
    }

    // ── guardarSinonimoAlimento (unificar una variante con el canónico) ──
    if (action === 'guardarSinonimoAlimento' && req.method === 'POST') {
      const { variante, alimento_canonico } = req.body;
      if (!variante || !alimento_canonico) return res.status(200).json({ ok: false, error: 'Faltan campos' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/alimentos_sinonimos?on_conflict=variante', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ variante, alimento_canonico })
      });
      if (!r.ok) {
        const errTxt = await r.text().catch(() => '');
        console.error('guardarSinonimoAlimento failed:', r.status, errTxt);
        return res.status(200).json({ ok: false, error: errTxt || ('HTTP ' + r.status) });
      }
      return res.status(200).json({ ok: true });
    }

    // ── eliminarSinonimoAlimento (admin) ────────────────────────
    if (action === 'eliminarSinonimoAlimento' && req.method === 'POST') {
      const { variante } = req.body;
      if (!variante) return res.status(200).json({ ok: false });
      const r = await fetch(SUPABASE_URL + '/rest/v1/alimentos_sinonimos?variante=eq.' + encodeURIComponent(variante), {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      return res.status(200).json({ ok: r.ok });
    }

    if (action === 'getProductosTienda') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/tienda_productos?activo=eq.true&select=*&order=categoria.asc,orden.asc', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const data = await r.json();
      return res.status(200).json({ productos: Array.isArray(data) ? data : [] });
    }

    // ── getPromoCumpleProductos (público) — los productos que Elsa marcó
    // para aparecer en la página de promo de cumpleaños ─────────────
    if (action === 'getPromoCumpleProductos') {
      const r = await fetch(
        SUPABASE_URL + '/rest/v1/promo_cumple_productos?select=orden,descuento_pct,regalo_texto,tienda_productos(*)&order=orden.asc',
        { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
      );
      const data = await r.json();
      const productos = (Array.isArray(data) ? data : [])
        .filter(row => row.tienda_productos && row.tienda_productos.activo)
        .map(row => Object.assign({}, row.tienda_productos, { descuento_pct: row.descuento_pct || null, regalo_texto: row.regalo_texto || null }));
      return res.status(200).json({ productos });
    }

    // ── togglePromoCumpleProducto (admin) — agregar o quitar un
    // producto de la promo de cumpleaños, con descuento y/o regalo ──
    if (action === 'togglePromoCumpleProducto' && req.method === 'POST') {
      const { producto_id, activo, descuento_pct, regalo_texto } = req.body;
      if (!producto_id) return res.status(200).json({ ok: false, error: 'Falta producto_id' });
      if (activo) {
        const r = await fetch(SUPABASE_URL + '/rest/v1/promo_cumple_productos?on_conflict=producto_id', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify({ producto_id, descuento_pct: descuento_pct || null, regalo_texto: regalo_texto || null })
        });
        return res.status(200).json({ ok: r.ok });
      } else {
        const r = await fetch(SUPABASE_URL + '/rest/v1/promo_cumple_productos?producto_id=eq.' + encodeURIComponent(producto_id), {
          method: 'DELETE',
          headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
        });
        return res.status(200).json({ ok: r.ok });
      }
    }

    // ── getPromoCumpleProductosAdmin — ids + descuento + regalo ya
    // guardados, para pintar los campos en el admin ──────────────────
    if (action === 'getPromoCumpleProductosAdmin') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/promo_cumple_productos?select=producto_id,descuento_pct,regalo_texto', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const data = await r.json();
      const filas = Array.isArray(data) ? data : [];
      return res.status(200).json({
        ids: filas.map(r => r.producto_id),
        descuentos: filas.reduce((acc, r) => { acc[r.producto_id] = r.descuento_pct; return acc; }, {}),
        regalos: filas.reduce((acc, r) => { acc[r.producto_id] = r.regalo_texto; return acc; }, {})
      });
    }

    // ── getProductosTiendaAdmin (todos, incluye inactivos) ──────
    if (action === 'getProductosTiendaAdmin') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/tienda_productos?select=*&order=categoria.asc,orden.asc', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const data = await r.json();
      return res.status(200).json({ productos: Array.isArray(data) ? data : [] });
    }

    // ── crearProductoTienda (admin) ─────────────────────────────
    if (action === 'crearProductoTienda' && req.method === 'POST') {
      const { nombre, descripcion, precio, imagen, imagenes, categoria, especie, orden, envio_incluido, costo_envio, condicion, stock } = req.body;
      if (!nombre || !categoria) return res.status(200).json({ ok: false, error: 'Faltan campos' });
      const stockCrear = validarStockProducto(stock);
      if (!stockCrear.ok) return res.status(200).json({ ok: false, error: 'El stock debe ser un número entero de 0 en adelante.' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/tienda_productos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ nombre, descripcion: descripcion || '', precio: precio || null, imagen: imagen || null, categoria, especie: especie || 'Todos', orden: orden || 0, activo: true, envio_incluido: envio_incluido || false, costo_envio: costo_envio || null, condicion: condicion || 'Nuevo', stock: stockCrear.valor, ...limpiarImagenesProducto(imagenes) })
      });
      if (!r.ok) {
        const errTxt = await r.text().catch(() => '');
        console.error('crearProductoTienda failed:', r.status, errTxt);
        return res.status(200).json({ ok: false, error: errTxt || ('HTTP ' + r.status) });
      }
      return res.status(200).json({ ok: true });
    }

    // ── actualizarProductoTienda (admin) ─────────────────────────
    if (action === 'actualizarProductoTienda' && req.method === 'POST') {
      const { id, ...campos } = req.body;
      if (!id) return res.status(200).json({ ok: false, error: 'id requerido' });
      // Fotos adicionales: solo URLs http(s), máximo 10. Una lista vacía las borra todas.
      if ('imagenes' in campos) campos.imagenes = limpiarImagenesProducto(campos.imagenes, true).imagenes;
      if ('stock' in campos) {
        const st = validarStockProducto(campos.stock);
        if (!st.ok) return res.status(200).json({ ok: false, error: 'El stock debe ser un número entero de 0 en adelante.' });
        campos.stock = st.valor;
      }
      const r = await fetch(SUPABASE_URL + '/rest/v1/tienda_productos?id=eq.' + encodeURIComponent(id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify(campos)
      });
      if (!r.ok) {
        // Antes solo devolvía ok:false y el Admin mostraba "desconocido". Ahora
        // muestra el motivo real (ej. si falta la columna "imagenes" en la tabla).
        const errTxt = await r.text().catch(() => '');
        console.error('actualizarProductoTienda failed:', r.status, errTxt);
        return res.status(200).json({ ok: false, error: errTxt || ('HTTP ' + r.status) });
      }
      return res.status(200).json({ ok: true });
    }

    // ── eliminarProductoTienda (admin) ─────────────────────────────
    if (action === 'eliminarProductoTienda' && req.method === 'POST') {
      const { id } = req.body;
      if (!id) return res.status(200).json({ ok: false });
      const r = await fetch(SUPABASE_URL + '/rest/v1/tienda_productos?id=eq.' + encodeURIComponent(id), {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── getLikesResumen (conteos + cuáles ya dio like el usuario) ──
    if (action === 'getLikesResumen' && req.method === 'POST') {
      const { uids, email } = req.body;
      if (!Array.isArray(uids) || !uids.length) return res.status(200).json({ conteos: {}, misLikes: [] });
      const uidsUpper = uids.map(u => String(u).toUpperCase());
      const r = await fetch(SUPABASE_URL + '/rest/v1/likes_mascotas?uid_mascota=in.(' + uidsUpper.map(u => encodeURIComponent(u)).join(',') + ')&select=uid_mascota,email_liker', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const data = await r.json();
      const conteos = {};
      const misLikes = [];
      const emailL = (email || '').trim().toLowerCase();
      (Array.isArray(data) ? data : []).forEach(row => {
        conteos[row.uid_mascota] = (conteos[row.uid_mascota] || 0) + 1;
        if (emailL && row.email_liker === emailL) misLikes.push(row.uid_mascota);
      });
      return res.status(200).json({ conteos, misLikes });
    }

    // ── toggleLike ───────────────────────────────────────────────
    if (action === 'toggleLike' && req.method === 'POST') {
      const { uid_mascota, email } = req.body;
      if (!uid_mascota || !email) return res.status(200).json({ ok: false });
      const uid = uid_mascota.toUpperCase();
      const emailL = email.trim().toLowerCase();

      const rCheck = await fetch(SUPABASE_URL + '/rest/v1/likes_mascotas?uid_mascota=eq.' + encodeURIComponent(uid) + '&email_liker=eq.' + encodeURIComponent(emailL) + '&select=id', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const existente = await rCheck.json();

      if (Array.isArray(existente) && existente.length) {
        await fetch(SUPABASE_URL + '/rest/v1/likes_mascotas?id=eq.' + existente[0].id, {
          method: 'DELETE',
          headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
        });
        return res.status(200).json({ ok: true, liked: false });
      } else {
        await fetch(SUPABASE_URL + '/rest/v1/likes_mascotas', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
          body: JSON.stringify({ uid_mascota: uid, email_liker: emailL })
        });
        return res.status(200).json({ ok: true, liked: true });
      }
    }

    // ── getReglasSalud (público — usado por salud.html) ────────
    if (action === 'getReglasSalud') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/reglas_salud?activo=eq.true&select=*&order=orden.asc', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const data = await r.json();
      return res.status(200).json({ reglas: Array.isArray(data) ? data : [] });
    }

    // ── actualizarTipoPelo ──────────────────────────────────────
    if (action === 'actualizarTipoPelo' && req.method === 'POST') {
      const { uid, tipo_pelo } = req.body;
      if (!uid || !tipo_pelo) return res.status(200).json({ ok: false });
      const r = await fetch(SUPABASE_URL + '/rest/v1/mascotas?uid=eq.' + encodeURIComponent(uid.toUpperCase()), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ tipo_pelo })
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── getReglasSaludAdmin (todas, incluye inactivas) ─────────
    if (action === 'getReglasSaludAdmin') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/reglas_salud?select=*&order=especie.asc,orden.asc', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const data = await r.json();
      return res.status(200).json({ reglas: Array.isArray(data) ? data : [] });
    }

    // ── crearReglaSalud (admin) ─────────────────────────────────
    if (action === 'crearReglaSalud' && req.method === 'POST') {
      const { especie, tipo_pelo, nombre, tipo, frecuencia_meses, tip, descripcion, etiqueta, link_compra, texto_boton_compra, orden } = req.body;
      if (!especie || !nombre || !tipo || !frecuencia_meses) return res.status(200).json({ ok: false, error: 'Faltan campos' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/reglas_salud', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ especie, tipo_pelo: tipo_pelo || null, nombre, tipo, frecuencia_meses, tip: tip || '', descripcion: descripcion || '', etiqueta: etiqueta || null, link_compra: link_compra || null, texto_boton_compra: texto_boton_compra || null, orden: orden || 0, activo: true })
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── actualizarReglaSalud (admin) ─────────────────────────────
    if (action === 'actualizarReglaSalud' && req.method === 'POST') {
      const { id, ...campos } = req.body;
      if (!id) return res.status(200).json({ ok: false, error: 'id requerido' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/reglas_salud?id=eq.' + encodeURIComponent(id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify(campos)
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── eliminarReglaSalud (admin) ────────────────────────────────
    if (action === 'eliminarReglaSalud' && req.method === 'POST') {
      const { id } = req.body;
      if (!id) return res.status(200).json({ ok: false });
      const r = await fetch(SUPABASE_URL + '/rest/v1/reglas_salud?id=eq.' + encodeURIComponent(id), {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── getCondicionesDisponibles (público — lista para elegir) ──
    if (action === 'getCondicionesDisponibles') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/condiciones_disponibles?activo=eq.true&select=*&order=nombre.asc', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const data = await r.json();
      return res.status(200).json({ condiciones: Array.isArray(data) ? data : [] });
    }

    // ── getMascotaCondiciones (condiciones de una mascota específica) ──
    if (action === 'getMascotaCondiciones') {
      const uid = (req.query.uid || '').toUpperCase();
      if (!uid) return res.status(200).json({ condiciones: [] });
      const r = await fetch(SUPABASE_URL + '/rest/v1/mascota_condiciones?uid_mascota=eq.' + encodeURIComponent(uid) + '&select=*,condiciones_disponibles(*)', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const data = await r.json();
      return res.status(200).json({ condiciones: Array.isArray(data) ? data : [] });
    }

    // ── agregarCondicionMascota ───────────────────────────────
    if (action === 'agregarCondicionMascota' && req.method === 'POST') {
      const { uid_mascota, condicion_id, fecha_diagnostico } = req.body;
      const uid = (uid_mascota || '').toUpperCase();
      if (!uid || !condicion_id) return res.status(200).json({ ok: false });
      const r = await fetch(SUPABASE_URL + '/rest/v1/mascota_condiciones', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ uid_mascota: uid, condicion_id, fecha_diagnostico: fecha_diagnostico || null })
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── quitarCondicionMascota ─────────────────────────────────
    if (action === 'quitarCondicionMascota' && req.method === 'POST') {
      const { id } = req.body;
      if (!id) return res.status(200).json({ ok: false });
      const r = await fetch(SUPABASE_URL + '/rest/v1/mascota_condiciones?id=eq.' + encodeURIComponent(id), {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── getCondicionesAdmin (todas, incluye inactivas) ─────────
    if (action === 'getCondicionesAdmin') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/condiciones_disponibles?select=*&order=nombre.asc', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const data = await r.json();
      return res.status(200).json({ condiciones: Array.isArray(data) ? data : [] });
    }

    // ── crearCondicion (admin) ─────────────────────────────────
    if (action === 'crearCondicion' && req.method === 'POST') {
      const { nombre, recomendacion, tip, link_compra, texto_boton_compra } = req.body;
      if (!nombre || !recomendacion) return res.status(200).json({ ok: false, error: 'Faltan campos' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/condiciones_disponibles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ nombre, recomendacion, tip: tip || '', link_compra: link_compra || null, texto_boton_compra: texto_boton_compra || null, activo: true })
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── actualizarCondicion (admin) ─────────────────────────────
    if (action === 'actualizarCondicion' && req.method === 'POST') {
      const { id, ...campos } = req.body;
      if (!id) return res.status(200).json({ ok: false, error: 'id requerido' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/condiciones_disponibles?id=eq.' + encodeURIComponent(id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify(campos)
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── eliminarCondicion (admin) ────────────────────────────────
    if (action === 'eliminarCondicion' && req.method === 'POST') {
      const { id } = req.body;
      if (!id) return res.status(200).json({ ok: false });
      const r = await fetch(SUPABASE_URL + '/rest/v1/condiciones_disponibles?id=eq.' + encodeURIComponent(id), {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── getRegistrosSalud ──────────────────────────────────────
    if (action === 'getRegistrosSalud') {
      const uid = (req.query.uid || '').toUpperCase();
      if (!uid) return res.status(200).json({ registros: [] });
      const r = await fetch(SUPABASE_URL + '/rest/v1/registros_salud?uid_mascota=eq.' + encodeURIComponent(uid) + '&select=*&order=fecha_aplicacion.desc', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const data = await r.json();
      return res.status(200).json({ registros: Array.isArray(data) ? data : [] });
    }

    // ── agregarRegistroSalud ───────────────────────────────────
    if (action === 'agregarRegistroSalud' && req.method === 'POST') {
      const { uid_mascota, tipo, nombre_especifico, fecha_aplicacion, foto_comprobante, email } = req.body;
      const uid = (uid_mascota || '').toUpperCase();
      if (!uid || !tipo || !nombre_especifico || !fecha_aplicacion) {
        return res.status(200).json({ ok: false, error: 'Faltan campos' });
      }
      const r = await fetch(SUPABASE_URL + '/rest/v1/registros_salud', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ uid_mascota: uid, tipo, nombre_especifico, fecha_aplicacion, foto_comprobante: foto_comprobante || null })
      });
      if (!r.ok) { console.error('agregarRegistroSalud failed:', r.status, await r.text().catch(()=>'')); return res.status(200).json({ ok:false }); }

      // Puntos: +2 por agregar el registro, +1 extra si subió foto (no bloqueante)
      if (email) {
        const pts = foto_comprobante ? 3 : 2;
        fetch(SUPABASE_URL + '/rest/v1/puntos', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
          body: JSON.stringify({ email: email.toLowerCase(), accion: 'registro_salud', puntos: pts, referencia: uid })
        }).catch(() => {});
      }
      return res.status(200).json({ ok: true });
    }

    // ── getRuletaPremios (público — para dibujar la rueda) ─────
    if (action === 'getRuletaPremios') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/ruleta_premios?activo=eq.true&select=*&order=orden.asc', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const data = await r.json();
      return res.status(200).json({ premios: Array.isArray(data) ? data : [] });
    }

    // ── girarRuleta ─────────────────────────────────────────────
    // Una sola vez por email, para siempre. Si ya giró, devuelve el
    // mismo resultado guardado (no vuelve a sortear).
    // ── checkRuletaGiro (solo consulta, no dispara giro) ────────
    if (action === 'checkRuletaGiro') {
      const email = (req.query.email || '').trim().toLowerCase();
      if (!email) return res.status(200).json({ ya_giro: false });
      const r = await fetch(SUPABASE_URL + '/rest/v1/ruleta_giros?email=eq.' + encodeURIComponent(email) + '&select=*,ruleta_premios(*)', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const data = await r.json();
      if (Array.isArray(data) && data.length) {
        return res.status(200).json({ ya_giro: true, premio: data[0].ruleta_premios });
      }
      return res.status(200).json({ ya_giro: false });
    }

    if (action === 'girarRuleta' && req.method === 'POST') {
      const { email, uid_mascota, dueno } = req.body;
      if (!email || !uid_mascota) return res.status(200).json({ ok: false, error: 'Faltan datos' });
      const emailL = email.trim().toLowerCase();

      const rYaGiro = await fetch(SUPABASE_URL + '/rest/v1/ruleta_giros?email=eq.' + encodeURIComponent(emailL) + '&select=*,ruleta_premios(*)', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const yaGiroData = await rYaGiro.json();
      if (Array.isArray(yaGiroData) && yaGiroData.length) {
        return res.status(200).json({ ok: true, ya_giro: true, premio: yaGiroData[0].ruleta_premios });
      }

      const rPremios = await fetch(SUPABASE_URL + '/rest/v1/ruleta_premios?activo=eq.true&select=*', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const premios = await rPremios.json();
      if (!Array.isArray(premios) || !premios.length) return res.status(200).json({ ok: false, error: 'Sin premios configurados' });

      const totalPeso = premios.reduce((s, p) => s + Number(p.probabilidad || 0), 0);
      let dado = Math.random() * totalPeso;
      let elegido = premios[premios.length - 1];
      for (const p of premios) {
        if (dado < Number(p.probabilidad || 0)) { elegido = p; break; }
        dado -= Number(p.probabilidad || 0);
      }

      // Guardar el giro (esto es lo que evita que vuelva a girar)
      await fetch(SUPABASE_URL + '/rest/v1/ruleta_giros', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ uid_mascota, email: emailL, premio_id: elegido.id })
      });

      // Aplicar el premio segun su tipo
      if (elegido.tipo === 'puntos') {
        fetch(SUPABASE_URL + '/rest/v1/puntos', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
          body: JSON.stringify({ email: emailL, accion: 'ruleta_premio', puntos: Number(elegido.valor || 0) })
        }).catch(() => {});
      } else if (elegido.tipo === 'premium') {
        const hasta = new Date();
        hasta.setMonth(hasta.getMonth() + Number(elegido.valor || 1));
        fetch(SUPABASE_URL + '/rest/v1/mascotas?uid=eq.' + encodeURIComponent(uid_mascota.toUpperCase()), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
          body: JSON.stringify({ premium: true, premium_hasta: hasta.toISOString().split('T')[0] })
        }).catch(() => {});
      } else if (elegido.tipo === 'entrega') {
        // Crea una solicitud visible en el admin (misma tabla que los canjes de puntos.html)
        fetch(SUPABASE_URL + '/rest/v1/canjes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
          body: JSON.stringify({ email: emailL, dueno: dueno || '', premio: elegido.nombre + (elegido.patrocinador ? ' (' + elegido.patrocinador + ')' : ''), puntos_usados: 0, estado: 'pendiente' })
        }).catch(() => {});
      }

      // Notificar por correo — al ganador y a info@revistapetmi.com (no bloqueante)
      fetch('https://script.google.com/macros/s/AKfycbxrE4a8FX3e1FWPfKeNjMPzBWPKiJl94MaHa0sQFVVJgJzKCYkwH60A_N_zFrqihDWt/exec', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'notificarPremioRuleta', email: emailL, dueno: dueno || '', premio: elegido.nombre, tipo: elegido.tipo, patrocinador: elegido.patrocinador || '' })
      }).catch(() => {});

      return res.status(200).json({ ok: true, ya_giro: false, premio: elegido });
    }

    // ── getRuletaPremiosAdmin (todos, incluye inactivos) ───────
    if (action === 'getRuletaPremiosAdmin') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/ruleta_premios?select=*&order=orden.asc', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const data = await r.json();
      return res.status(200).json({ premios: Array.isArray(data) ? data : [] });
    }

    // ── getRuletaGiros (admin — historial de quién giró y qué ganó) ──
    if (action === 'getRuletaGiros') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/ruleta_giros?select=*,ruleta_premios(nombre,tipo,patrocinador)&order=created_at.desc', {
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      const data = await r.json();
      return res.status(200).json({ giros: Array.isArray(data) ? data : [] });
    }

    // ── crearRuletaPremio (admin) ────────────────────────────────
    if (action === 'crearRuletaPremio' && req.method === 'POST') {
      const { nombre, tipo, valor, probabilidad, patrocinador, color, orden } = req.body;
      if (!nombre || !tipo || probabilidad == null) return res.status(200).json({ ok: false, error: 'Faltan campos' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/ruleta_premios', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ nombre, tipo, valor: valor || null, probabilidad, patrocinador: patrocinador || null, color: color || '#00B4B4', orden: orden || 0, activo: true })
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── actualizarRuletaPremio (admin) ───────────────────────────
    if (action === 'actualizarRuletaPremio' && req.method === 'POST') {
      const { id, ...campos } = req.body;
      if (!id) return res.status(200).json({ ok: false, error: 'id requerido' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/ruleta_premios?id=eq.' + encodeURIComponent(id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify(campos)
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── eliminarRuletaPremio (admin) ──────────────────────────────
    if (action === 'eliminarRuletaPremio' && req.method === 'POST') {
      const { id } = req.body;
      if (!id) return res.status(200).json({ ok: false });
      const r = await fetch(SUPABASE_URL + '/rest/v1/ruleta_premios?id=eq.' + encodeURIComponent(id), {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── getPuntos ──────────────────────────────────────────────
    if (action === 'getPuntos') {
      const email = req.query.email || '';
      if (!email) return res.status(200).json({ puntos: [], total: 0 });
      const r = await fetch(SUPABASE_URL + '/rest/v1/puntos?email=eq.' + encodeURIComponent(email) + '&select=accion,puntos,created_at&order=created_at.desc', {
        headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY }
      });
      const rows = await r.json();
      const total = Array.isArray(rows) ? rows.reduce((s, r) => s + (r.puntos || 0), 0) : 0;
      return res.status(200).json({ puntos: rows || [], total });
    }

    // ── registrarPunto ─────────────────────────────────────────
    if (action === 'registrarPunto' && req.method === 'POST') {
      const { email, accion, puntos, referencia } = req.body;
      if (!email || !accion || !puntos) return res.status(200).json({ ok: false });
      // Evitar duplicados en acciones únicas
      const UNICAS = ['perfil_completo', 'instalar_app'];
      // juego_diario y trivia_diaria: max 1 por dia
      const hoy = new Date().toISOString().split('T')[0];
      const ACCIONES_DIARIAS = ['juego_diario', 'trivia_diaria'];
      if(ACCIONES_DIARIAS.includes(accion)){
        const checkDia = await fetch(SUPABASE_URL + '/rest/v1/puntos?email=eq.' + encodeURIComponent(email) + '&accion=eq.' + accion + '&created_at=gte.' + hoy + '&select=id&limit=1', { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } });
        const diaRows = await checkDia.json();
        if(Array.isArray(diaRows) && diaRows.length > 0) return res.status(200).json({ ok: false, msg: 'Ya jugaste hoy' });
      }
      if (UNICAS.includes(accion)) {
        const check = await fetch(SUPABASE_URL + '/rest/v1/puntos?email=eq.' + encodeURIComponent(email) + '&accion=eq.' + accion + '&select=id&limit=1', {
          headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY }
        });
        const existing = await check.json();
        if (Array.isArray(existing) && existing.length > 0) return res.status(200).json({ ok: false, msg: 'Ya registrado' });
      }
      const r = await fetch(SUPABASE_URL + '/rest/v1/puntos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
        body: JSON.stringify({ email, accion, puntos, referencia: referencia || null })
      });
      return res.status(200).json({ ok: r.ok });
    }

    // ── verificarLogin ────────────────────────────────────────
    if (action === 'verificarLogin' && req.method === 'POST') {
      const { email, nombreMascota } = req.body;
      if (!email || !nombreMascota) return res.status(200).json({ ok: false, msg: 'Datos incompletos' });

      const emailL  = email.trim().toLowerCase();
      const nombreL = nombreMascota.trim().toLowerCase();

      // Buscar todas las mascotas con ese email (case-insensitive)
      const queryUrl = SUPABASE_URL + '/rest/v1/mascotas?select=uid,nombre,email,dueno,foto,especie,premium,angelito&limit=20&email=eq.' + encodeURIComponent(emailL);
      const r = await fetch(queryUrl, {
        headers: {
          'apikey': SUPABASE_SERVICE_KEY,
          'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY
        }
      });
      const mascotas = await r.json();

      // Si no es array o está vacío — email no existe
      if (!Array.isArray(mascotas) || mascotas.length === 0) {
        return res.status(200).json({ ok: false, msg: 'Datos incorrectos', code: 'NO_ACCOUNT' });
      }

      // Limpiar caracteres invisibles del nombre buscado
      const limpiar = s => s
        .normalize('NFD')           // separar acentos
        .replace(/[\u0300-\u036f]/g, '') // quitar acentos
        .replace(/[^a-z0-9\s]/g, '') // solo alfanuméricos
        .replace(/\s+/g, ' ')
        .trim();

      const nombreNorm = limpiar(nombreL);

      // Buscar mascota que coincida — angelito puede ser bool o string
      const match = mascotas.find(m => {
        if (!m.nombre) return false;
        const esAngelito = m.angelito === true || m.angelito === 'true' || m.angelito === 1;
        if (esAngelito) return false;
        const nombreDB = limpiar(m.nombre.toLowerCase());
        return nombreDB === nombreNorm;
      });

      if (!match) {
        return res.status(200).json({ ok: false, msg: 'Datos incorrectos' });
      }

      // ✅ Login exitoso
      return res.status(200).json({
        ok: true,
        email: emailL,
        dueno: mascotas[0].dueno || '',
        mascotas: mascotas.filter(m => !m.angelito).map(m => ({
          uid: m.uid, nombre: m.nombre, especie: m.especie,
          foto: m.foto, premium: m.premium
        }))
      });
    }


    // ── enviarOTP — fallback login sin nombre ──────────────────
    if (action === 'enviarOTP' && req.method === 'POST') {
      const { email } = req.body;
      if (!email) return res.status(200).json({ ok: false });
      const emailL = email.trim().toLowerCase();

      // Verificar que el email existe
      const r = await fetch(
        SUPABASE_URL + '/rest/v1/mascotas?email=ilike.' + encodeURIComponent(emailL) +
        '&select=uid,dueno&limit=1',
        { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
      );
      const rows = await r.json();
      if (!rows || !rows.length) {
        return res.status(200).json({ ok: false, msg: 'No encontramos ese correo' });
      }

      // Generar código 6 dígitos
      const code = String(Math.floor(100000 + Math.random() * 900000));
      const expires = new Date(Date.now() + 10 * 60 * 1000).toISOString(); // 10 min

      // Guardar en Supabase
      await fetch(SUPABASE_URL + '/rest/v1/otp_codes', {
        method: 'POST',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json', 'Prefer': 'return=minimal' },
        body: JSON.stringify({ email: emailL, code, expires_at: expires, used: false })
      });

      // Enviar via el servicio OTP aislado
      const resultadoLogin = await _enviarCodigoOTPPorCorreo(emailL, code, rows[0].dueno || '', 'enviarOTP (login)');
      if (!resultadoLogin.ok) return res.status(200).json({ ok: false, msg: resultadoLogin.error });
      return res.status(200).json({ ok: true });
    }

    // ── verificarOTP ───────────────────────────────────────────
    if (action === 'verificarOTP' && req.method === 'POST') {
      const { email, code } = req.body;
      if (!email || !code) return res.status(200).json({ ok: false });
      const emailL = email.trim().toLowerCase();
      const now = new Date().toISOString();

      const r = await fetch(
        SUPABASE_URL + '/rest/v1/otp_codes?email=ilike.' + encodeURIComponent(emailL) +
        '&code=eq.' + encodeURIComponent(code.trim()) +
        '&used=eq.false&expires_at=gte.' + encodeURIComponent(now) +
        '&select=id&order=created_at.desc&limit=1',
        { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
      );
      const rows = await r.json();
      if (!rows || !rows.length) {
        return res.status(200).json({ ok: false, msg: 'Código incorrecto o expirado' });
      }

      // Marcar como usado
      await fetch(SUPABASE_URL + '/rest/v1/otp_codes?id=eq.' + rows[0].id, {
        method: 'PATCH',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json', 'Prefer': 'return=minimal' },
        body: JSON.stringify({ used: true })
      });

      // Devolver datos del usuario
      const mr = await fetch(
        SUPABASE_URL + '/rest/v1/mascotas?email=ilike.' + encodeURIComponent(emailL) +
        '&select=uid,nombre,email,dueno,foto,especie,premium&limit=20',
        { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
      );
      const mascotas = await mr.json();
      return res.status(200).json({
        ok: true, email: emailL,
        dueno: mascotas[0]?.dueno || '',
        mascotas: mascotas.map(m => ({ uid: m.uid, nombre: m.nombre, especie: m.especie, foto: m.foto, premium: m.premium }))
      });
    }


    // ── wc_predecir ───────────────────────────────────────────
    if (action === 'wc_predecir' && req.method === 'POST') {
      const { email, partido_id, prediccion } = req.body;
      if (!email || !partido_id || !prediccion) return res.status(200).json({ ok: false });
      const emailL = email.trim().toLowerCase();
      const pr = await fetch(SUPABASE_URL + '/rest/v1/wc_partidos?id=eq.' + partido_id + '&select=fecha', { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } });
      const parts = await pr.json();
      if (!parts || !parts[0]) return res.status(200).json({ ok: false, msg: 'Partido no encontrado' });
      const cierre = new Date(new Date(parts[0].fecha).getTime() - 30*60*1000);
      if (cierre <= new Date()) return res.status(200).json({ ok: false, msg: 'Predicciones cerradas (30 min antes del partido)' });
      const r = await fetch(SUPABASE_URL + '/rest/v1/wc_predicciones?on_conflict=email,partido_id', {
        method: 'POST',
        headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ email: emailL, partido_id, prediccion })
      });
      return res.status(200).json({ ok: r.ok });
    }


    // ── wc_porcentajes ────────────────────────────────────────
    if (action === 'wc_porcentajes') {
      const r = await fetch(SUPABASE_URL + '/rest/v1/wc_predicciones?select=partido_id,prediccion', { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } });
      const preds = await r.json();
      if (!Array.isArray(preds)) return res.status(200).json({ porcentajes: {} });

      const byPartido = {};
      preds.forEach(p => {
        if (!byPartido[p.partido_id]) byPartido[p.partido_id] = { equipo1: 0, empate: 0, equipo2: 0, total: 0 };
        if (byPartido[p.partido_id][p.prediccion] !== undefined) {
          byPartido[p.partido_id][p.prediccion]++;
          byPartido[p.partido_id].total++;
        }
      });

      const porcentajes = {};
      Object.keys(byPartido).forEach(id => {
        const d = byPartido[id];
        if (d.total === 0) { porcentajes[id] = null; return; }
        porcentajes[id] = {
          total: d.total,
          equipo1: Math.round((d.equipo1 / d.total) * 100),
          empate:  Math.round((d.empate  / d.total) * 100),
          equipo2: Math.round((d.equipo2 / d.total) * 100)
        };
      });

      return res.status(200).json({ porcentajes });
    }

    // ── wc_ranking ────────────────────────────────────────────
    if (action === 'wc_ranking') {
      // Paginar para evitar el límite de 1000 filas por defecto de Supabase
      const PAGE = 1000;
      let allPreds = [];
      let offset   = 0;
      let keepGoing = true;
      while (keepGoing) {
        const r = await fetch(
          SUPABASE_URL + '/rest/v1/wc_predicciones?select=email,puntos,acerto&acerto=not.is.null&limit=' + PAGE + '&offset=' + offset,
          { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'count=none' } }
        );
        const page = await r.json();
        if (!Array.isArray(page) || page.length === 0) { keepGoing = false; break; }
        allPreds = allPreds.concat(page);
        if (page.length < PAGE) keepGoing = false;
        offset += PAGE;
      }
      if (!allPreds.length) return res.status(200).json({ ranking: [] });
      const byEmail = {};
      allPreds.forEach(p => {
        if (!byEmail[p.email]) byEmail[p.email] = { email: p.email, puntos: 0, aciertos: 0, predicciones: 0 };
        byEmail[p.email].puntos      += (p.puntos || 0);
        byEmail[p.email].aciertos    += (p.acerto ? 1 : 0);
        byEmail[p.email].predicciones += 1;
      });
      const ranking = Object.values(byEmail).sort((a,b) => b.puntos-a.puntos || b.aciertos-a.aciertos).slice(0,50);
      return res.status(200).json({ ranking });
    }

    // ── wc_marcarResultado (admin) ────────────────────────────
    if (action === 'wc_marcarResultado' && req.method === 'POST') {
      const { partido_id, resultado, adminKey } = req.body;
      if (adminKey !== 'petmiadmin2026') return res.status(200).json({ ok: false, msg: 'No autorizado' });
      if (!partido_id || !resultado) return res.status(200).json({ ok: false });
      // Verificar que no tenga resultado ya
      const chk = await fetch(SUPABASE_URL + '/rest/v1/wc_partidos?id=eq.' + partido_id + '&select=resultado,fecha,fase', { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } });
      const chkData = await chk.json();
      if (chkData && chkData[0] && chkData[0].resultado) {
        return res.status(200).json({ ok: false, msg: 'Este partido ya tiene resultado: ' + chkData[0].resultado });
      }
      const fase = (chkData && chkData[0] && chkData[0].fase) || 'grupos';
      const fasesBonus = ['ronda16', 'cuartos', 'semis', 'final', 'bronze'];
      const esBonus = fasesBonus.includes(fase);
      await fetch(SUPABASE_URL + '/rest/v1/wc_partidos?id=eq.' + partido_id, { method: 'PATCH', headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json', 'Prefer': 'return=minimal' }, body: JSON.stringify({ resultado }) });
      const pr = await fetch(SUPABASE_URL + '/rest/v1/wc_predicciones?partido_id=eq.' + partido_id + '&select=id,email,prediccion', { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } });
      const preds = await pr.json();
      if (!Array.isArray(preds)) return res.status(200).json({ ok: true, procesados: 0 });
      let aciertos = 0;
      for (const pred of preds) {
        const acerto = pred.prediccion === resultado;
        // Ronda 16+: 5pts por acierto. Grupos/R32: 2pts ganador, 1pt empate
        const puntos = !acerto ? 0 : (esBonus ? 5 : (resultado === 'empate' ? 1 : 2));
        await fetch(SUPABASE_URL + '/rest/v1/wc_predicciones?id=eq.' + pred.id, { method: 'PATCH', headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json', 'Prefer': 'return=minimal' }, body: JSON.stringify({ acerto, puntos }) });
        if (acerto) aciertos++;
      }
      return res.status(200).json({ ok: true, procesados: preds.length, aciertos, fase, esBonus });
    }

    // ── markAngel ─────────────────────────────────────────────
    if (action === 'markAngel' && req.method === 'POST') {
      const { uid, esAngel, fechaAngelito } = req.body;
      if (!uid) return res.status(200).json({ ok: false, error: 'uid requerido' });

      const patch = { angelito: true };
      // Si el frontend no manda la fecha, usar HOY por defecto — sin esto,
      // fecha_angelito se queda vacía y el correo automático diario
      // (que busca fecha_angelito = hoy) nunca se dispara para esta mascota.
      patch.fecha_angelito = fechaAngelito || new Date().toISOString().split('T')[0];

      const r = await fetch(
        SUPABASE_URL + '/rest/v1/mascotas?uid=eq.' + encodeURIComponent(uid.toUpperCase()),
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'apikey': SUPABASE_SERVICE_KEY,
            'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY,
            'Prefer': 'return=minimal'
          },
          body: JSON.stringify(patch)
        }
      );
      if (!r.ok) {
        let errMsg = '';
        try { errMsg = JSON.stringify(await r.json()); } catch(e) { errMsg = await r.text().catch(()=>''); }
        console.error('[markAngel] Supabase error', r.status, errMsg);
        return res.status(200).json({ ok: false, error: errMsg });
      }
      console.log('[markAngel] OK — uid:', uid, 'fecha:', fechaAngelito);
      return res.status(200).json({ ok: true });
    }

    // ── verificarSorteo ──────────────────────────────────────────
    // Los 2 ganadores se eligen AL AZAR entre quienes participaron en
    // la quiniela, la primera vez que alguien verifica — y esa elección
    // se guarda en la tabla "config" para que sea la misma para todos
    // (usa on_conflict=clave con ignore-duplicates para evitar que 2
    // peticiones simultáneas elijan ganadores distintos).
    if (action === 'verificarSorteo' && req.method === 'POST') {
      const { email } = req.body;
      if (!email) return res.status(200).json({ ok: false, msg: 'Email requerido' });
      const emailL = email.trim().toLowerCase();
      try {
        const rPart = await fetch(
          SUPABASE_URL + '/rest/v1/wc_predicciones?email=ilike.' + encodeURIComponent(emailL) + '&select=email&limit=1',
          { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
        );
        const rows = await rPart.json();
        if (!Array.isArray(rows) || rows.length === 0)
          return res.status(200).json({ ok: false, msg: 'Este email no participó en la quiniela.' });

        const GANADORES = await _obtenerOElegirGanadoresSorteo();

        let yaGiro = false, resultadoPrevio = null;
        try {
          const rSpin = await fetch(
            SUPABASE_URL + '/rest/v1/wc_sorteo?email=eq.' + encodeURIComponent(emailL) + '&select=resultado,es_ganador&limit=1',
            { headers: { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY } }
          );
          if (rSpin.ok) {
            const s = await rSpin.json();
            if (Array.isArray(s) && s.length > 0) { yaGiro = true; resultadoPrevio = s[0].resultado; }
          }
        } catch(e) {}
        if (yaGiro) return res.status(200).json({ ok: true, ya_giro: true, resultado: resultadoPrevio, ganador: resultadoPrevio === 'ganador' });
        const esGanador = GANADORES.includes(emailL);
        try {
          await fetch(SUPABASE_URL + '/rest/v1/wc_sorteo', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'Prefer': 'return=minimal' },
            body: JSON.stringify({ email: emailL, resultado: esGanador ? 'ganador' : 'no_ganador', es_ganador: esGanador })
          });
        } catch(e) {}
        return res.status(200).json({ ok: true, ganador: esGanador, ya_giro: false });
      } catch(err) {
        console.error('[verificarSorteo]', err.message);
        return res.status(200).json({ ok: false, msg: 'Error verificando participación.' });
      }
    }

        return res.status(200).json({ status: 'PetMi Supabase API activa', version: GALERIA_VERSION, commit: String(process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0, 7), ambiente: process.env.VERCEL_ENV || '' });

  } catch(err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
}
