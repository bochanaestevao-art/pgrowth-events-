import { createHash, randomBytes } from 'node:crypto';

const SUPABASE_URL = process.env.SUPABASE_URL ? new URL(process.env.SUPABASE_URL).origin : '';
const ANON_KEY = process.env.SUPABASE_ANON_KEY;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const VALHALLA_BASE_URL = (process.env.VALHALLA_BASE_URL || ('https:' + '/' + '/' + 'valhalla1' + '.openstreetmap.de')).replace(/\/+$/, '');
const ALLOWED_ORIGINS = new Set([
  'https:' + '/' + '/' + 'pgrowth-events' + '.vercel.app',
  'https:' + '/' + '/' + 'pgrowth-admin' + '.vercel.app'
]);

function send(res, status, data) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json(data);
}

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

function cors(req, res) {
  const origin = req.headers.origin || '';
  if (ALLOWED_ORIGINS.has(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function clean(value, max = 500) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function coordinate(value, min, max, label) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) fail(`${label} inválida.`);
  return n;
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function distanceMeters(aLat, aLon, bLat, bLon) {
  const rad = value => value * Math.PI / 180;
  const dLat = rad(bLat - aLat);
  const dLon = rad(bLon - aLon);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function nearestRouteDistance(point, coordinates) {
  if (!Array.isArray(coordinates) || coordinates.length < 2) return Infinity;

  const radius = 6371000;
  const rad = Math.PI / 180;
  const cosLat = Math.cos(point.lat * rad);

  const project = (coordinate) => ({
    x: (coordinate[0] - point.lon) * rad * radius * cosLat,
    y: (coordinate[1] - point.lat) * rad * radius
  });

  const step = Math.max(1, Math.floor((coordinates.length - 1) / 2500));
  let nearest = Infinity;

  for (let i = 0; i < coordinates.length - 1; i += step) {
    const j = Math.min(i + step, coordinates.length - 1);
    const a = project(coordinates[i]);
    const b = project(coordinates[j]);

    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lengthSquared = dx * dx + dy * dy;

    let t = lengthSquared === 0
      ? 0
      : -(a.x * dx + a.y * dy) / lengthSquared;

    t = Math.max(0, Math.min(1, t));

    const x = a.x + t * dx;
    const y = a.y + t * dy;
    const distance = Math.sqrt(x * x + y * y);

    if (distance < nearest) nearest = distance;
  }

  return nearest;
}

async function db(path, method = 'GET', body = undefined, prefer = 'return=representation') {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: prefer
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  const raw = await response.text();
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; }
  if (!response.ok) {
    const message = data?.message || data?.details || data?.hint || 'Erro na base de dados.';
    const status = response.status === 404 ? 404 : response.status === 409 ? 409 : 500;
    fail(message, status);
  }
  return data;
}

async function dbAll(path, pageSize = 1000) {
  const all = [];
  for (let offset = 0; offset < 100000; offset += pageSize) {
    const separator = path.includes('?') ? '&' : '?';
    const rows = await db(`${path}${separator}limit=${pageSize}&offset=${offset}`);
    if (!Array.isArray(rows) || !rows.length) break;
    all.push(...rows);
    if (rows.length < pageSize) break;
  }
  return all;
}

async function rpc(name, body) {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  const raw = await response.text();
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; }
  if (!response.ok) {
    const message = data?.message || data?.details || data?.hint || 'Não foi possível concluir a operação.';
    const sqlState = data?.code;
    const status = sqlState === '42501' ? 403 : sqlState === 'P0002' ? 404 : ['55000','23505'].includes(sqlState) ? 409 : 400;
    fail(message, status);
  }
  return data;
}

async function authenticate(req) {
  const match = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!match) fail('Inicie sessão para continuar.', 401);
  const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: ANON_KEY, Authorization: `Bearer ${match[1]}` }
  });
  if (!response.ok) fail('Sessão inválida ou expirada.', 401);
  const user = await response.json();
  if (!user?.id) fail('Utilizador não autenticado.', 401);
  return user;
}

async function isAdmin(userId) {
  const rows = await db(`fitness_admins?user_id=eq.${encodeURIComponent(userId)}&select=user_id&limit=1`);
  return Array.isArray(rows) && rows.length > 0;
}

async function requireActivePass(userId) {
  const now = encodeURIComponent(new Date().toISOString());
  const passes = await db(`fitness_athlete_passes?user_id=eq.${encodeURIComponent(userId)}&status=eq.ACTIVE&valid_until=gt.${now}&select=id&limit=1`);
  if (!passes?.length) fail('É necessário ter um Passe Completo activo para organizar corridas de equipa.', 403);
}

async function requireOrganizer(race, userId) {
  if (race.created_by !== userId) fail('Só o organizador que criou a corrida pode executar esta operação.', 403);
  if (race.organizer_type === 'TEAM') {
    await requireActivePass(userId);
    const teams = await db(`fitness_teams?id=eq.${encodeURIComponent(race.team_id)}&select=id,organizer_id,status&limit=1`);
    if (!teams?.[0] || teams[0].organizer_id !== userId || teams[0].status !== 'ACTIVE') {
      fail('A autorização do organizador da equipa já não é válida.', 403);
    }
  } else {
    const members = await db(`fitness_company_members?company_id=eq.${encodeURIComponent(race.company_id)}&user_id=eq.${encodeURIComponent(userId)}&status=eq.ACTIVE&select=role&limit=1`);
    if (!members?.[0] || !['OWNER', 'COMPANY_ADMIN'].includes(members[0].role)) {
      fail('É necessária autorização de proprietário ou administrador da empresa.', 403);
    }
  }
}

async function getRace(raceId) {
  const rows = await db(`fitness_route_challenges?id=eq.${encodeURIComponent(raceId)}&select=*&limit=1`);
  if (!rows?.length) fail('Corrida não encontrada.', 404);
  return rows[0];
}

async function calculateRoute(start, finish) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 18000);
  try {
    const response = await fetch(`${VALHALLA_BASE_URL}/route`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        locations: [
          { lat: start.lat, lon: start.lon },
          { lat: finish.lat, lon: finish.lon }
        ],
        costing: 'pedestrian',
        units: 'km',
        format: 'osrm',
        shape_format: 'geojson',
        directions_type: 'none'
      })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.code !== 'Ok' || !data.routes?.[0]?.geometry?.coordinates) {
      fail('Não foi possível calcular um percurso pedonal entre estes pontos. Escolhe pontos ligados por caminhos ou estradas acessíveis.', 422);
    }
    const route = data.routes[0];
    const coordinates = route.geometry.coordinates;
    if (!Array.isArray(coordinates) || coordinates.length < 2 || coordinates.length > 20000) {
      fail('O serviço de mapas devolveu um percurso inválido.', 502);
    }
    const distanceM = Math.round(Number(route.distance));
    if (!Number.isFinite(distanceM) || distanceM < 20 || distanceM > 200000) {
      fail('A distância calculada está fora dos limites permitidos (20 m a 200 km).', 422);
    }
    return {
      geojson: { type: 'LineString', coordinates },
      distance_m: distanceM,
      provider: 'OPENSTREETMAP_VALHALLA',
      profile: 'pedestrian'
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function preview(body) {
  const start = {
    lat: coordinate(body.startLat, -90, 90, 'Latitude de partida'),
    lon: coordinate(body.startLon, -180, 180, 'Longitude de partida')
  };
  const finish = {
    lat: coordinate(body.finishLat, -90, 90, 'Latitude de chegada'),
    lon: coordinate(body.finishLon, -180, 180, 'Longitude de chegada')
  };
  return { route: await calculateRoute(start, finish), start, finish };
}

async function createRace(body, user) {
  const organizerType = clean(body.organizerType, 20).toUpperCase();
  if (!['COMPANY', 'TEAM'].includes(organizerType)) fail('Tipo de organizador inválido.');
  const companyId = organizerType === 'COMPANY' ? clean(body.companyId, 80) : '';
  const teamId = organizerType === 'TEAM' ? clean(body.teamId, 80) : '';
  if (organizerType === 'COMPANY' && !companyId) fail('Indica a empresa organizadora.');
  if (organizerType === 'TEAM' && !teamId) fail('Indica a equipa organizadora.');

  const title = clean(body.title, 140);
  if (title.length < 3) fail('O título deve ter pelo menos 3 caracteres.');
  const description = clean(body.description, 3000);
  const start = {
    lat: coordinate(body.startLat, -90, 90, 'Latitude de partida'),
    lon: coordinate(body.startLon, -180, 180, 'Longitude de partida')
  };
  const finish = {
    lat: coordinate(body.finishLat, -90, 90, 'Latitude de chegada'),
    lon: coordinate(body.finishLon, -180, 180, 'Longitude de chegada')
  };

  if (organizerType === 'TEAM') {
    await requireActivePass(user.id);
    const rows = await db(`fitness_teams?id=eq.${encodeURIComponent(teamId)}&select=id,organizer_id,status&limit=1`);
    if (!rows?.[0] || rows[0].organizer_id !== user.id || rows[0].status !== 'ACTIVE') fail('Só o organizador de uma equipa activa pode criar esta corrida.', 403);
  } else {
    const rows = await db(`fitness_company_members?company_id=eq.${encodeURIComponent(companyId)}&user_id=eq.${encodeURIComponent(user.id)}&status=eq.ACTIVE&select=role&limit=1`);
    if (!rows?.[0] || !['OWNER', 'COMPANY_ADMIN'].includes(rows[0].role)) fail('Só o proprietário ou administrador da empresa pode criar esta corrida.', 403);
  }

  const route = await calculateRoute(start, finish);
  const plannedStart = body.startsAt ? new Date(body.startsAt) : null;
  if (plannedStart && !Number.isFinite(plannedStart.getTime())) fail('Data de início inválida.');
  if (plannedStart && plannedStart.getTime() < Date.now() + 60000) fail('A hora planeada deve estar pelo menos um minuto no futuro.');
  const registrationLimit = body.registrationLimit == null || body.registrationLimit === '' ? null : Number(body.registrationLimit);
  if (registrationLimit !== null && (!Number.isInteger(registrationLimit) || registrationLimit < 1 || registrationLimit > 100000)) fail('Limite de participantes inválido.');

  const code = randomBytes(6).toString('hex').toUpperCase();
  const rows = await db('fitness_route_challenges', 'POST', {
    public_code: code,
    organizer_type: organizerType,
    company_id: companyId || null,
    team_id: teamId || null,
    created_by: user.id,
    title,
    description: description || null,
    start_lat: start.lat,
    start_lon: start.lon,
    finish_lat: finish.lat,
    finish_lon: finish.lon,
    route_geojson: route.geojson,
    route_distance_m: route.distance_m,
    route_provider: route.provider,
    route_profile: route.profile,
    starts_at: plannedStart?.toISOString() || null,
    status: 'DRAFT',
    registration_limit: registrationLimit
  });
  return { race: rows?.[0] || null, route, invitationUrl: 'https:' + '/' + '/' + 'pgrowth-events' + '.vercel.app/fitness/percurso.html?code=' + encodeURIComponent(code) };
}

async function addParticipant(body, user, race) {
  await requireOrganizer(race, user.id);
  if (!['DRAFT', 'OPEN'].includes(race.status)) fail('As inscrições já estão encerradas.', 409);
  const targetUserId = clean(body.userId, 80);
  if (!targetUserId) fail('Indica o utilizador a convidar.');
  let targetTeamId = null;
  if (body.teamId) {
    targetTeamId = clean(body.teamId, 80);
    const memberships = await db(`fitness_team_memberships?team_id=eq.${encodeURIComponent(targetTeamId)}&user_id=eq.${encodeURIComponent(targetUserId)}&status=eq.ACTIVE&select=id&limit=1`);
    if (!memberships?.length) fail('O participante não pertence activamente à equipa indicada.', 422);
  } else if (race.organizer_type === 'TEAM') {
    targetTeamId = race.team_id;
    const memberships = await db(`fitness_team_memberships?team_id=eq.${encodeURIComponent(targetTeamId)}&user_id=eq.${encodeURIComponent(targetUserId)}&status=eq.ACTIVE&select=id&limit=1`);
    if (!memberships?.length) targetTeamId = null;
  }
  const token = randomBytes(32).toString('base64url');
  const participant = await rpc('fitness_route_invite_participant', {
    p_race_id: race.id,
    p_user_id: targetUserId,
    p_team_id: targetTeamId,
    p_token_hash: hash(token),
    p_invited_by: user.id
  });
  return { participant, invitationToken: token, invitationUrl: 'https:' + '/' + '/' + 'pgrowth-events' + '.vercel.app/fitness/percurso.html?invite=' + encodeURIComponent(token) };
}

async function acceptInvite(body, user) {
  const token = clean(body.token, 200);
  if (token.length < 30) fail('Convite inválido.');
  const rows = await db(`fitness_route_participants?invitation_token_hash=eq.${hash(token)}&user_id=eq.${encodeURIComponent(user.id)}&select=id,race_id,status&limit=1`);
  if (!rows?.[0]) fail('Convite não encontrado ou não pertence a esta conta.', 404);
  const participant = rows[0];
  if (participant.status === 'ACCEPTED') return { success: true, participant };
  if (participant.status !== 'PENDING') fail('Este convite já não está disponível.', 409);
  const accepted = await rpc('fitness_route_accept_invite', {
    p_race_id: participant.race_id,
    p_user_id: user.id,
    p_token_hash: hash(token)
  });
  return { success: true, participant: accepted };
}

async function declineInvite(body, user) {
  const token = clean(body.token, 200);
  if (token.length < 30) fail('Convite inválido.');
  const tokenHash = hash(token);
  const rows = await db(`fitness_route_participants?invitation_token_hash=eq.${tokenHash}&user_id=eq.${encodeURIComponent(user.id)}&select=id,race_id,status&limit=1`);
  if (!rows?.[0]) fail('Convite não encontrado ou não pertence a esta conta.', 404);
  if (rows[0].status !== 'PENDING') fail('Este convite já não pode ser recusado.', 409);
  const participant = await rpc('fitness_route_decline_invite', {
    p_race_id: rows[0].race_id,
    p_user_id: user.id,
    p_token_hash: tokenHash
  });
  return { success: true, participant };
}

async function syncGps(body, user) {
  const raceId = clean(body.raceId, 80);
  const chunkId = clean(body.chunkId, 120);
  const points = body.points;
  if (!raceId || !/^[A-Za-z0-9_-]{8,120}$/.test(chunkId)) fail('Identificador de sincronização inválido.');
  if (!Array.isArray(points) || points.length < 1 || points.length > 250) fail('Cada bloco deve conter entre 1 e 250 pontos GPS.');
  const race = await getRace(raceId);
  if (race.status !== 'RUNNING') fail('A corrida não está em andamento.', 409);
  const attempts = await db(`fitness_route_attempts?race_id=eq.${encodeURIComponent(raceId)}&user_id=eq.${encodeURIComponent(user.id)}&status=eq.ACTIVE&select=id&limit=1`);
  if (!attempts?.[0]) fail('Não existe uma sessão GPS activa para esta corrida.', 403);
  const routeCoordinates = race.route_geojson?.coordinates;
  if (!Array.isArray(routeCoordinates) || routeCoordinates.length < 2) fail('O percurso oficial desta corrida está indisponível.', 500);
  const safePoints = points.map(point => {
    const lat = coordinate(point?.lat, -90, 90, 'Latitude GPS');
    const lon = coordinate(point?.lon, -180, 180, 'Longitude GPS');
    const at = new Date(point?.at);
    if (!Number.isFinite(at.getTime())) fail('Data de um ponto GPS inválida.');
    if (at.getTime() < new Date(race.official_started_at).getTime() - 5000 || at.getTime() > Date.now() + 120000) fail('Um ponto GPS está fora do período permitido.');
    if (nearestRouteDistance({ lat, lon }, routeCoordinates) > 180) fail('Um ponto GPS está demasiado afastado do percurso oficial (limite de 180 m).', 422);
    return { lat, lon, at: at.toISOString() };
  });
  for (let i = 1; i < safePoints.length; i++) {
    const previous = safePoints[i - 1];
    const current = safePoints[i];
    const elapsedMs = new Date(current.at).getTime() - new Date(previous.at).getTime();

    if (elapsedMs <= 0) {
      fail('Os pontos GPS devem ter horários crescentes e estar por ordem cronológica.');
    }

    const distance = distanceMeters(
      previous.lat, previous.lon,
      current.lat, current.lon
    );
    const speed = distance / (elapsedMs / 1000);

    if (speed > 20) {
      fail('Movimento GPS incompatível com uma corrida a pé. Ponto rejeitado.', 422);
    }
  }
  const accepted = await rpc('fitness_route_store_gps_chunk', {
    p_race_id: raceId,
    p_user_id: user.id,
    p_client_chunk_id: chunkId,
    p_points: safePoints,
    p_first_recorded_at: safePoints[0].at,
    p_last_recorded_at: safePoints[safePoints.length - 1].at
  });
  return { success: true, accepted: Number(accepted) || 0, chunkId };
}

export default async function handler(req, res) {
  cors(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return send(res, 405, { error: 'Método não permitido.' });
  if (!SUPABASE_URL || !ANON_KEY || !SERVICE_KEY) return send(res, 500, { error: 'Configuração Supabase incompleta.' });

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const action = clean(body.action, 60);
    const user = await authenticate(req);

    if (action === 'route-preview') return send(res, 200, await preview(body));
    if (action === 'create') return send(res, 201, await createRace(body, user));
    if (action === 'accept-invite') return send(res, 200, await acceptInvite(body, user));
    if (action === 'decline-invite') return send(res, 200, await declineInvite(body, user));
    if (action === 'join-by-code') {
      const code = clean(body.publicCode, 20).toUpperCase();
      if (!/^[A-F0-9]{12}$/.test(code)) fail('Código de convite inválido.');
      let teamId = null;
      if (body.teamId) {
        teamId = clean(body.teamId, 80);
        const memberships = await db(`fitness_team_memberships?team_id=eq.${encodeURIComponent(teamId)}&user_id=eq.${encodeURIComponent(user.id)}&status=eq.ACTIVE&select=id&limit=1`);
        if (!memberships?.length) fail('Não pertences activamente à equipa indicada.', 403);
      } else {
        const memberships = await db(`fitness_team_memberships?user_id=eq.${encodeURIComponent(user.id)}&status=eq.ACTIVE&select=team_id&limit=2`);
        if (memberships?.length === 1) teamId = memberships[0].team_id;
      }
      const participant = await rpc('fitness_route_join_by_code', { p_public_code: code, p_user_id: user.id, p_team_id: teamId });
      return send(res, 200, { success: true, participant });
    }
    if (action === 'public-details') {
      const code = clean(body.publicCode, 20).toUpperCase();
      if (!/^[A-F0-9]{12}$/.test(code)) fail('Código de convite inválido.');
      const rows = await db(`fitness_route_challenges?public_code=eq.${encodeURIComponent(code)}&select=id,public_code,organizer_type,title,description,start_lat,start_lon,finish_lat,finish_lon,route_geojson,route_distance_m,starts_at,status,registration_limit,created_at&limit=1`);
      if (!rows?.[0]) fail('Corrida não encontrada.', 404);
      return send(res, 200, { race: rows[0] });
    }
    if (action === 'private-invite-details') {
      const token = clean(body.token, 200);
      if (token.length < 30) fail('Convite inválido.');
      const participants = await db(`fitness_route_participants?invitation_token_hash=eq.${hash(token)}&user_id=eq.${encodeURIComponent(user.id)}&status=eq.PENDING&select=race_id&limit=1`);
      if (!participants?.[0]) fail('Convite não encontrado ou não pertence a esta conta.', 404);
      const race = await getRace(participants[0].race_id);
      return send(res, 200, { race });
    }
    if (action === 'race-session') {
      const race = await getRace(clean(body.raceId, 80));
      const participants = await db(`fitness_route_participants?race_id=eq.${encodeURIComponent(race.id)}&user_id=eq.${encodeURIComponent(user.id)}&select=id,status&limit=1`);
      if (!participants?.[0] || !['ACCEPTED', 'COMPLETED', 'DNF'].includes(participants[0].status)) fail('Não tens uma inscrição confirmada nesta corrida.', 403);
      const attempts = await db(`fitness_route_attempts?race_id=eq.${encodeURIComponent(race.id)}&user_id=eq.${encodeURIComponent(user.id)}&select=id,status,started_at,finished_at,elapsed_ms&limit=1`);
      return send(res, 200, { race, participant: participants[0], attempt: attempts?.[0] || null, canTrack: race.status === 'RUNNING' && attempts?.[0]?.status === 'ACTIVE' });
    }
    if (action === 'sync-gps') return send(res, 200, await syncGps(body, user));

    if (action === 'invite') {
      const race = await getRace(clean(body.raceId, 80));
      return send(res, 201, await addParticipant(body, user, race));
    }

    if (action === 'publish' || action === 'start' || action === 'close') {
      const race = await getRace(clean(body.raceId, 80));
      await requireOrganizer(race, user.id);
      if (action === 'publish') {
        if (race.status !== 'DRAFT') fail('Só é possível publicar uma corrida em rascunho.', 409);
        const rows = await db(`fitness_route_challenges?id=eq.${encodeURIComponent(race.id)}&status=eq.DRAFT`, 'PATCH', { status: 'OPEN', updated_at: new Date().toISOString() });
        return send(res, 200, { race: rows?.[0] || null });
      }
      if (action === 'start') return send(res, 200, { race: await rpc('fitness_route_start_challenge', { p_race_id: race.id, p_actor_id: user.id }) });
      return send(res, 200, { race: await rpc('fitness_route_close_challenge', { p_race_id: race.id, p_actor_id: user.id, p_is_admin: false }) });
    }

    if (action === 'finish') {
      const raceId = clean(body.raceId, 80);
      const finishId = clean(body.clientFinishId, 120);
      return send(res, 200, { attempt: await rpc('fitness_route_finish_attempt', {
        p_race_id: raceId, p_user_id: user.id,
        p_client_finish_id: finishId
      }) });
    }

    if (action === 'my-races') {
      const participantRows = await db(`fitness_route_participants?user_id=eq.${encodeURIComponent(user.id)}&status=in.(ACCEPTED,COMPLETED,DNF)&select=race_id`);
      const ids = [...new Set((participantRows || []).map(row => row.race_id))];
      const owned = await db(`fitness_route_challenges?created_by=eq.${encodeURIComponent(user.id)}&select=id,public_code,organizer_type,company_id,team_id,created_by,title,description,route_distance_m,starts_at,official_started_at,status,registration_limit,closed_at,created_at&order=created_at.desc`);
      const participated = ids.length ? await db(`fitness_route_challenges?id=in.(${ids.join(',')})&select=id,public_code,organizer_type,company_id,team_id,created_by,title,description,route_distance_m,starts_at,official_started_at,status,registration_limit,closed_at,created_at&order=created_at.desc`) : [];
      const all = new Map([...(owned || []), ...(participated || [])].map(race => [race.id, race]));
      return send(res, 200, { races: [...all.values()], participantRaceIds: ids });
    }

    if (action === 'admin-list' || action === 'admin-details' || action === 'admin-remove-participant' || action === 'admin-close' || action === 'admin-correct-time') {
      if (!(await isAdmin(user.id))) fail('Acesso exclusivo à administração PGrowth.', 403);
      if (action === 'admin-list') {
        const races = await db('fitness_route_challenges?select=id,public_code,organizer_type,company_id,team_id,created_by,title,description,route_distance_m,starts_at,official_started_at,status,registration_limit,closed_at,created_at&order=created_at.desc&limit=200');
        return send(res, 200, { races });
      }
      const race = await getRace(clean(body.raceId, 80));
      if (action === 'admin-details') {
        const [participants, results, audit] = await Promise.all([
          dbAll(`fitness_route_participants?race_id=eq.${encodeURIComponent(race.id)}&select=id,user_id,team_id,status,accepted_at,created_at&order=created_at.asc`),
          dbAll(`fitness_route_results?race_id=eq.${encodeURIComponent(race.id)}&select=*&order=result_type.asc,rank.asc.nullslast`),
          db(`fitness_route_audit_logs?race_id=eq.${encodeURIComponent(race.id)}&select=*&order=created_at.desc&limit=100`)
        ]);
        return send(res, 200, { race, participants, results, audit });
      }
      if (action === 'admin-correct-time') {
        const userId = clean(body.userId, 80);
        const elapsedMs = Number(body.elapsedMs);
        if (!Number.isSafeInteger(elapsedMs) || elapsedMs <= 0 || elapsedMs > 86400000) fail('Tempo corrigido inválido.');
        const reason = clean(body.reason, 500);
        if (reason.length < 10) fail('Indica o motivo da correcção (mínimo 10 caracteres).');
        await rpc('fitness_route_admin_correct_time', { p_race_id: race.id, p_user_id: userId, p_actor_id: user.id, p_elapsed_ms: elapsedMs, p_reason: reason });
        return send(res, 200, { success: true });
      }
      if (race.status === 'CLOSED') fail('A corrida está encerrada. Apenas correcções administrativas auditadas são permitidas.', 409);
      if (action === 'admin-close') return send(res, 200, { race: await rpc('fitness_route_close_challenge', { p_race_id: race.id, p_actor_id: user.id, p_is_admin: true }) });
      const participantId = clean(body.participantId, 80);
      const rows = await db(`fitness_route_participants?id=eq.${encodeURIComponent(participantId)}&race_id=eq.${encodeURIComponent(race.id)}&select=id,user_id,status&limit=1`);
      if (!rows?.[0]) fail('Participante não encontrado.', 404);
      await rpc('fitness_route_admin_remove_participant', {
        p_race_id: race.id,
        p_participant_id: participantId,
        p_actor_id: user.id,
        p_reason: clean(body.reason, 500)
      });
      return send(res, 200, { success: true });
    }

    fail('Operação não reconhecida.', 404);
  } catch (error) {
    const status = Number.isInteger(error.status) ? error.status : 500;
    if (status >= 500) console.error('PGrowth route challenge:', error);
    return send(res, status, { error: status >= 500 ? 'Ocorreu um erro no motor de desafios de percurso.' : error.message });
  }
}
