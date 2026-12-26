/**
 * FVS - Conector Supabase Auth (solo PIN) + REST + Realtime
 */

const SUPABASE_URL = 'https://jvbkvtmwmzffjcxikdrr.supabase.co';
const SUPABASE_REST_URL = 'https://jvbkvtmwmzffjcxikdrr.supabase.co/rest/v1/';
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_3rY_Sdj0pkR1OU_nqBx2cA_DZ1mET2v';
const AUTH_EMAIL = 'familia@fvs.app';

let _cache = { catalogo: [], calendario: [], compras: [], pendientes: [], gastos: [] };
let TAREAS_TABLE = 'tareas';
let _rtChannel = null;
let _sbClient = null;

function getSbClient() {
  if (!_sbClient && window.supabase && window.supabase.createClient) {
    _sbClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
        storageKey: 'fvs_auth_session'
      }
    });
  }
  return _sbClient;
}

async function getAccessToken() {
  const client = getSbClient();
  if (!client) return null;
  const { data } = await client.auth.getSession();
  return data && data.session ? data.session.access_token : null;
}

async function sbRequest(endpoint, method = 'GET', body = null, extraHeaders = {}) {
  const token = await getAccessToken();
  if (!token) throw new Error('UNAUTHORIZED');

  const headers = {
    'apikey': SUPABASE_PUBLISHABLE_KEY,
    'Authorization': `Bearer ${token}`,
    'Content-Type': 'application/json',
    ...extraHeaders
  };

  const options = { method, headers };
  if (body !== null) options.body = JSON.stringify(body);

  const res = await fetch(`${SUPABASE_REST_URL}${endpoint}`, options);
  if (res.status === 401 || res.status === 403) {
    throw new Error('UNAUTHORIZED');
  }
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Supabase ${res.status}: ${errText}`);
  }
  if (res.status === 204) return null;
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function safeSelect(endpoint) {
  try {
    return (await sbRequest(endpoint)) || [];
  } catch (e) {
    if (e.message === 'UNAUTHORIZED') throw e;
    return [];
  }
}

function todayStrLocal() {
  const d = new Date();
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${dd}/${mm}/${d.getFullYear()}`;
}

async function fetchUrlMetadataClient(url) {
  try {
    if (!url || !/^https?:\/\//i.test(url.trim())) return { success: false };
    const res = await fetch(`https://api.microlink.io?url=${encodeURIComponent(url.trim())}`);
    const json = await res.json();
    if (json.status !== 'success' || !json.data || !json.data.title) return { success: false };
    return {
      success: true,
      nombre: json.data.title.trim().slice(0, 90),
      precio: 0,
      imagen: (json.data.image && json.data.image.url) ? json.data.image.url : ''
    };
  } catch (e) {
    return { success: false };
  }
}

function upsertLocal(list, item) {
  const idx = list.findIndex(x => String(x.id) === String(item.id));
  if (idx >= 0) list[idx] = item;
  else list.push(item);
}

function mapTareaRow(r) {
  return {
    id: r.id,
    titulo: r.titulo,
    fecha: r.fecha || '',
    quien: r.asignado || r.quien || 'Papá',
    hecho: Boolean(r.completada !== undefined ? r.completada : r.hecho)
  };
}

function mapGastoRow(r) {
  return {
    id: r.id,
    servicio: r.servicio,
    monto: Number(r.monto) || 0,
    fecha: r.fecha || '',
    quien: r.quien || 'Papá',
    pagado: Boolean(r.pagado)
  };
}

const FVS_DB = {
  async hasSession() {
    const token = await getAccessToken();
    return Boolean(token);
  },

  async loginWithPin(pin) {
    const client = getSbClient();
    if (!client) throw new Error('SDK de Supabase no cargó.');
    const { data, error } = await client.auth.signInWithPassword({
      email: AUTH_EMAIL,
      password: String(pin || '').trim()
    });
    if (error || !data.session) throw new Error('PIN incorrecto');
    return true;
  },

  async logout() {
    const client = getSbClient();
    if (_rtChannel && client) {
      await client.removeChannel(_rtChannel);
      _rtChannel = null;
    }
    if (client) await client.auth.signOut();
    _cache = { catalogo: [], calendario: [], compras: [], pendientes: [], gastos: [] };
    try { localStorage.removeItem('fvs_state_v1'); } catch (e) {}
  },

  async getTareas() {
    let rows;
    try {
      rows = (await sbRequest('tareas?select=*&order=id.asc')) || [];
      TAREAS_TABLE = 'tareas';
    } catch (e) {
      if (e.message === 'UNAUTHORIZED') throw e;
      rows = await safeSelect('pendientes?select=*&order=id.asc');
      TAREAS_TABLE = 'pendientes';
    }
    return rows.map(mapTareaRow);
  },

  async saveTarea(item) {
    const id = item.id || ('tar_' + Date.now());
    const done = Boolean(item.completada !== undefined ? item.completada : item.hecho);
    const who = item.asignado || item.quien || 'Papá';
    const payload = TAREAS_TABLE === 'tareas'
      ? { id, titulo: item.titulo, fecha: item.fecha || todayStrLocal(), asignado: who, completada: done }
      : { id, titulo: item.titulo, fecha: item.fecha || todayStrLocal(), quien: who, hecho: done };
    await sbRequest(`${TAREAS_TABLE}?on_conflict=id`, 'POST', payload, { 'Prefer': 'resolution=merge-duplicates' });
    return { id, titulo: item.titulo, fecha: payload.fecha, quien: who, hecho: done };
  },

  async toggleTarea(id, done) {
    const patch = TAREAS_TABLE === 'tareas' ? { completada: Boolean(done) } : { hecho: Boolean(done) };
    await sbRequest(`${TAREAS_TABLE}?id=eq.${encodeURIComponent(id)}`, 'PATCH', patch);
  },

  async deleteTarea(id) {
    await sbRequest(`${TAREAS_TABLE}?id=eq.${encodeURIComponent(id)}`, 'DELETE');
  },

  async getGastos() {
    const rows = await safeSelect('gastos?select=*&order=id.asc');
    return rows.map(mapGastoRow);
  },

  async saveGasto(item) {
    const id = item.id || ('gas_' + Date.now());
    const payload = {
      id,
      servicio: item.servicio,
      monto: Number(item.monto) || 0,
      fecha: item.fecha || todayStrLocal(),
      quien: item.quien || 'Papá',
      pagado: Boolean(item.pagado)
    };
    await sbRequest('gastos?on_conflict=id', 'POST', payload, { 'Prefer': 'resolution=merge-duplicates' });
    return payload;
  },

  async toggleGastoPagado(id, pagado) {
    const patch = { pagado: Boolean(pagado) };
    if (pagado) patch.fecha = todayStrLocal();
    await sbRequest(`gastos?id=eq.${encodeURIComponent(id)}`, 'PATCH', patch);
    return patch;
  },

  subscribeRealtime(onUpdate, onStatus) {
    const client = getSbClient();
    if (!client || _rtChannel) return;

    _rtChannel = client
      .channel('fvs-realtime')
      .on('postgres_changes', { event: '*', schema: 'public' }, payload => {
        const { table, eventType, new: rowNew, old: rowOld } = payload;

        if (table === 'tareas' || table === 'pendientes') {
          if (eventType === 'DELETE' && rowOld) {
            _cache.pendientes = _cache.pendientes.filter(x => String(x.id) !== String(rowOld.id));
          } else if (rowNew) {
            upsertLocal(_cache.pendientes, mapTareaRow(rowNew));
          }
        } else if (table === 'gastos') {
          if (eventType === 'DELETE' && rowOld) {
            _cache.gastos = _cache.gastos.filter(x => String(x.id) !== String(rowOld.id));
          } else if (rowNew) {
            upsertLocal(_cache.gastos, mapGastoRow(rowNew));
          }
        } else if (table === 'compras') {
          if (eventType === 'DELETE' && rowOld) {
            _cache.compras = _cache.compras.filter(x => String(x.id) !== String(rowOld.id));
          } else if (rowNew) {
            upsertLocal(_cache.compras, { ...rowNew, precio: Number(rowNew.precio) || 0 });
          }
        } else if (table === 'calendario') {
          if (eventType === 'DELETE' && rowOld) {
            _cache.calendario = _cache.calendario.filter(x => String(x.id) !== String(rowOld.id));
          } else if (rowNew) {
            upsertLocal(_cache.calendario, {
              id: rowNew.id,
              dia: rowNew.dia,
              comida: rowNew.comida,
              platoId: rowNew.plato_id,
              platoNombre: rowNew.plato_nombre
            });
          }
        } else if (table === 'catalogo') {
          if (eventType === 'DELETE' && rowOld) {
            _cache.catalogo = _cache.catalogo.filter(x => String(x.id) !== String(rowOld.id));
          } else if (rowNew) {
            upsertLocal(_cache.catalogo, rowNew);
          }
        }

        if (typeof onUpdate === 'function') onUpdate(_cache, table);
      })
      .subscribe(status => {
        if (typeof onStatus === 'function') onStatus(status);
      });
  }
};

window.FVS_DB = FVS_DB;

window.runServer = async function(action, ...args) {
  if (typeof setLoading === 'function') setLoading(true);
  try {
    let result;

    switch (action) {
      case 'getAllData': {
        const [tareas, gastos, catalogo, calendario, compras] = await Promise.all([
          FVS_DB.getTareas(),
          FVS_DB.getGastos(),
          safeSelect('catalogo?select=*&order=id.asc'),
          safeSelect('calendario?select=*&order=id.asc'),
          safeSelect('compras?select=*&order=id.asc')
        ]);

        _cache = {
          catalogo: catalogo || [],
          calendario: (calendario || []).map(c => ({
            id: c.id,
            dia: c.dia,
            comida: c.comida,
            platoId: c.plato_id,
            platoNombre: c.plato_nombre
          })),
          compras: (compras || []).map(c => ({ ...c, precio: Number(c.precio) || 0 })),
          pendientes: tareas,
          gastos
        };
        result = _cache;
        break;
      }

      case 'savePendiente':
      case 'saveTarea': {
        const saved = await FVS_DB.saveTarea(args[0]);
        upsertLocal(_cache.pendientes, saved);
        result = _cache;
        break;
      }
      case 'togglePendiente':
      case 'toggleTarea': {
        const item = _cache.pendientes.find(x => String(x.id) === String(args[0]));
        if (item) item.hecho = Boolean(args[1]);
        await FVS_DB.toggleTarea(args[0], args[1]);
        result = _cache;
        break;
      }
      case 'deletePendiente':
      case 'deleteTarea': {
        _cache.pendientes = _cache.pendientes.filter(x => String(x.id) !== String(args[0]));
        await FVS_DB.deleteTarea(args[0]);
        result = _cache;
        break;
      }

      case 'saveGasto': {
        const saved = await FVS_DB.saveGasto(args[0]);
        upsertLocal(_cache.gastos, saved);
        result = _cache;
        break;
      }
      case 'toggleGastoPagado': {
        const patch = await FVS_DB.toggleGastoPagado(args[0], args[1]);
        const item = _cache.gastos.find(x => String(x.id) === String(args[0]));
        if (item) Object.assign(item, patch);
        result = _cache;
        break;
      }

      case 'addMenuToCalendar': {
        const id = args[4] || ('cal_' + Date.now());
        await sbRequest('calendario', 'POST', {
          id, dia: args[0], comida: args[1], plato_id: args[2], plato_nombre: args[3]
        });
        upsertLocal(_cache.calendario, { id, dia: args[0], comida: args[1], platoId: args[2], platoNombre: args[3] });
        result = _cache;
        break;
      }
      case 'removeMenuFromCalendar': {
        _cache.calendario = _cache.calendario.filter(x => String(x.id) !== String(args[0]));
        await sbRequest(`calendario?id=eq.${encodeURIComponent(args[0])}`, 'DELETE');
        result = _cache;
        break;
      }
      case 'savePlato': {
        const p = args[0];
        const id = p.id || ('pl_' + Date.now());
        const item = { id, nombre: p.nombre, proteinas: p.proteinas || [], tipos: p.tipos || ['Hacer'] };
        await sbRequest('catalogo?on_conflict=id', 'POST', item, { 'Prefer': 'resolution=merge-duplicates' });
        upsertLocal(_cache.catalogo, item);
        result = _cache;
        break;
      }
      case 'deletePlato': {
        _cache.catalogo = _cache.catalogo.filter(x => String(x.id) !== String(args[0]));
        await sbRequest(`catalogo?id=eq.${encodeURIComponent(args[0])}`, 'DELETE');
        result = _cache;
        break;
      }
      case 'fetchUrlMetadata': {
        result = await fetchUrlMetadataClient(args[0]);
        break;
      }
      case 'saveCompra': {
        const c = args[0];
        const id = c.id || ('cmp_' + Date.now());
        const item = {
          id,
          nombre: c.nombre,
          precio: Number(c.precio) || 0,
          quien: c.quien || 'Papá',
          comprado: Boolean(c.comprado),
          url: c.url || '',
          imagen: c.imagen || '',
          fecha: c.fecha || todayStrLocal()
        };
        await sbRequest('compras?on_conflict=id', 'POST', item, { 'Prefer': 'resolution=merge-duplicates' });
        upsertLocal(_cache.compras, item);
        result = _cache;
        break;
      }
      case 'toggleCompra': {
        const item = _cache.compras.find(x => String(x.id) === String(args[0]));
        if (item) item.comprado = Boolean(args[1]);
        await sbRequest(`compras?id=eq.${encodeURIComponent(args[0])}`, 'PATCH', { comprado: Boolean(args[1]) });
        result = _cache;
        break;
      }
      case 'deleteCompra': {
        _cache.compras = _cache.compras.filter(x => String(x.id) !== String(args[0]));
        await sbRequest(`compras?id=eq.${encodeURIComponent(args[0])}`, 'DELETE');
        result = _cache;
        break;
      }

      default:
        throw new Error('Acción no válida: ' + action);
    }

    const warn = document.getElementById('api-warning');
    if (warn) warn.style.display = 'none';
    if (typeof setLoading === 'function') setLoading(false);
    return result;
  } catch (err) {
    if (typeof setLoading === 'function') setLoading(false);
    if (err.message === 'UNAUTHORIZED') {
      if (typeof showPinScreen === 'function') showPinScreen(false);
      throw err;
    }
    if (typeof showApiWarning === 'function') {
      showApiWarning('Error con Supabase: ' + err.message);
    }
    throw err;
  }
};
