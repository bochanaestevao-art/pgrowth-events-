(() => {
'use strict';

const API = 'https:' + String.fromCharCode(47, 47) + 'pgrowth-events-fitness-api.vercel.app/api';
const $ = id => document.getElementById(id);
const state = { token: null, queues: {} };

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({
    '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
  })[c]);
}

function message(text, type='') {
  const el = $('globalMessage');
  el.className = 'notice' + (type ? ' ' + type : '');
  el.textContent = text;
}

async function token() {
  if (!window.PGrowthSession?.token) throw new Error('Sessão PGrowth não encontrada. Entra novamente na tua conta.');
  const value = await window.PGrowthSession.token();
  if (!value) throw new Error('A sessão expirou. Inicia sessão novamente.');
  state.token = value;
  return value;
}

async function request(api, action, method='GET', payload={}) {
  const auth = await token();
  const url = new URL(API + '/' + api);
  const options = {
    method,
    headers: {
      'Authorization': 'Bearer ' + auth,
      'Content-Type': 'application/json'
    }
  };
  if (method === 'GET') url.searchParams.set('action', action);
  else options.body = JSON.stringify({ ...payload, action });

  const response = await fetch(url, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || data.message || `Erro HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function list(data, ...keys) {
  if (Array.isArray(data)) return data;
  for (const key of keys) if (Array.isArray(data?.[key])) return data[key];
  return [];
}

function date(value) {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? esc(value) : d.toLocaleString('pt-MZ');
}

function item(title, lines, buttons='') {
  return `<article class="item"><strong>${esc(title)}</strong>${lines.map(x=>`<p>${esc(x)}</p>`).join('')}${buttons ? `<div class="actions">${buttons}</div>` : ''}</article>`;
}

function actionButton(label, action, id, decision, danger=false) {
  return `<button class="${danger?'danger':''}" data-action="${action}" data-id="${esc(id)}" data-decision="${decision}">${label}</button>`;
}

function renderQueue(target, rows, renderer, empty='Não existem pedidos pendentes.') {
  $(target).innerHTML = rows.length ? rows.map(renderer).join('') : `<div class="empty">${empty}</div>`;
}

async function loadPasses() {
  const data = await request('pass', 'admin-orders');
  const rows = list(data, 'orders', 'data');
  state.queues.passes = rows;
  $('nPasses').textContent = rows.length;
  renderQueue('passQueue', rows, o => item(
    o.buyer_name || o.full_name || 'Pedido de Passe',
    [
      `Plano: ${o.plan_name || '—'} · Valor: ${o.requested_amount ?? '—'} MT`,
      `Referência: ${o.order_reference || o.id || '—'}`,
      `Pagamento: ${o.payment_method || '—'} · SMS de confirmação: ${o.payment_message || 'Não disponível'}`,
      `Data: ${date(o.created_at)}`
    ],
    actionButton('APROVAR','pass-review',o.id,'APPROVED') +
    actionButton('REJEITAR','pass-review',o.id,'REJECTED',true)
  ));
}

async function loadCoaches() {
  const data = await request('premium', 'coach-requests');
  const rows = list(data, 'requests', 'coachRequests', 'data');
  state.queues.coaches = rows;
  $('nCoaches').textContent = rows.length;
  renderQueue('coachQueue', rows, o => item(
    o.athlete_name || o.full_name || o.user_name || 'Pedido de acompanhamento',
    [
      `Treinador: ${o.coach_name || o.coach_user_id || '—'}`,
      `Atleta: ${o.athlete_id || o.user_id || '—'}`,
      `Nota: ${o.request_note || 'Sem nota adicional'}`,
      `Data: ${date(o.created_at)}`
    ],
    actionButton('APROVAR','coach-review',o.id,'APPROVED') +
    actionButton('REJEITAR','coach-review',o.id,'REJECTED',true)
  ));
}

async function loadCompanies() {
  const data = await request('corporate', 'ADMIN_LIST', 'POST');
  const rows = list(data, 'pending_payments', 'payments', 'pendingPayments');
  state.queues.companies = rows;
  $('nCompanies').textContent = rows.length;

  renderQueue('companyQueue', rows, o => {
    const paymentMessage = o.payment_message ||
      o.transfer_code ||
      o.payment_reference ||
      'Comprovativo não disponível neste registo antigo.';

    return `<article class="item">
      <strong>${esc(o.company_name || o.company?.name || 'Pagamento empresarial')}</strong>
      <p>Valor: ${esc(o.amount_mzn ?? o.amount ?? '—')} MT</p>
      <p>Empresa: ${esc(o.company_id || '—')}</p>
      <p>Método de pagamento: ${esc(o.payment_method || '—')}</p>
      <div style="margin:12px 0;padding:12px;border:1px solid #888;border-radius:8px;background:rgba(128,128,128,.08)">
        <strong>MENSAGEM COMPLETA DO COMPROVATIVO</strong>
        <div style="margin-top:8px;white-space:pre-wrap;overflow-wrap:anywhere">${esc(paymentMessage)}</div>
      </div>
      <p>Data: ${date(o.created_at)}</p>
      <div class="actions">
        ${actionButton('APROVAR','company-review',o.id,'APPROVED')}
        ${actionButton('REJEITAR','company-review',o.id,'REJECTED',true)}
      </div>
    </article>`;
  });
}

async function loadOrders() {
  const data = await request('marketplace', 'admin-orders');
  const rows = list(data, 'orders', 'data');
  state.queues.orders = rows;
  $('nOrders').textContent = rows.filter(x=>x.payment_status==='PENDING').length;
  renderQueue('orderQueue', rows, o => item(
    `${o.product_name || 'Produto'} · ${o.order_reference || ''}`,
    [
      `Cliente: ${o.buyer_name || '—'} · Telefone: ${o.phone || '—'}`,
      `Quantidade: ${o.quantity || 0} · Total: ${o.total_amount_mzn ?? '—'} MT`,
      `Pagamento: ${o.payment_method || '—'} · SMS de confirmação: ${o.payment_message || 'Não disponível'}`,
      `Estado: ${o.payment_status || '—'} · ${date(o.created_at)}`
    ],
    o.payment_status === 'PENDING'
      ? actionButton('APROVAR','order-review',o.id,'APPROVED') +
        actionButton('REJEITAR','order-review',o.id,'REJECTED',true)
      : ''
  ), 'Ainda não existem encomendas.');
}


async function loadAll() {
  $('refresh').disabled = true;

  try {
    await request('premium', 'coach-requests');
    $('adminProtected').hidden = false;
   $('refresh').hidden = false;
   $('logout').hidden = false;
   $('adminLogin').hidden = true;
   window.PGrowthAdminChallenges?.start?.();
  } catch (error) {
    $('refresh').disabled = false;
    throw error;
  }

  message('A carregar dados administrativos...');
  const jobs = [
    ['Passes',loadPasses],
    ['Treinadores',loadCoaches],
    ['Empresas',loadCompanies],
    ['Marketplace',loadOrders],
  ];
  const results = await Promise.allSettled(jobs.map(x=>x[1]()));
  const failed = results.map((r,i)=>r.status==='rejected' ? `${jobs[i][0]}: ${r.reason.message}` : null).filter(Boolean);
  $('refresh').disabled = false;

  if (failed.length === jobs.length) {
    message('Não foi possível confirmar o acesso administrativo. ' + failed.join(' | '), 'error');
  } else if (failed.length) {
    message('Central parcialmente carregada. Alguns módulos não responderam: ' + failed.join(' | '), 'error');
  } else {
    message('Sessão validada. Dados administrativos actualizados.', 'good');
  }
}

async function perform(button) {
  const { action, id, decision } = button.dataset;
  if (!id) return;

  const isReject = decision === 'REJECTED';
  const confirmText = isReject
    ? 'Confirmas a rejeição deste pedido?'
    : 'Confirmas a aprovação deste pedido?';

  if (!window.confirm(confirmText)) return;

  button.disabled = true;

  try {
    if (action === 'pass-review') {
      await request('pass','admin-review','POST',{orderId:id,decision,adminNote:''});
    } else if (action === 'coach-review') {
      await request('premium','review-coach-request','POST',{requestId:id,decision,adminNote:''});
    } else if (action === 'company-review') {
      await request('corporate',decision==='APPROVED'?'ADMIN_APPROVE_PAYMENT':'ADMIN_REJECT_PAYMENT','POST',{payment_id:id,admin_note:''});
    } else if (action === 'order-review') {
      await request('marketplace','admin-review-order','POST',{orderId:id,decision,adminNote:''});
    }

    message('Operação enviada e aceite pelo servidor.', 'good');
    await loadAll();
  } catch (error) {
    message('Não foi possível concluir a operação: ' + error.message, 'error');
    button.disabled = false;
  }
}
document.addEventListener('click', event => {
  const button = event.target.closest('button[data-action]');
  if (button) perform(button);
});


$('adminLoginForm').addEventListener('submit', async event => {
  event.preventDefault();

  const button = $('adminLoginSubmit');
  const output = $('adminLoginMessage');
  button.disabled = true;
  output.textContent = 'A autenticar...';

  try {
    const identity = $('adminIdentity').value.trim();
    const password = $('adminPassword').value;

    if (password.length < 8) {
      throw new Error('A palavra-passe deve ter pelo menos 8 caracteres.');
    }

    let email;
    if (identity.includes('@')) {
      email = identity.toLowerCase();
    } else {
      let phone = identity.replace(/[ 	().-]/g, '');
      if (phone.startsWith('00258')) phone = phone.slice(2);
      if (phone.startsWith('+258')) phone = phone.slice(4);
      else if (phone.startsWith('258')) phone = phone.slice(3);

      if (phone.length !== 9 || phone[0] !== '8' || !/^[0-9]+$/.test(phone)) {
        throw new Error('Introduz um telefone moçambicano válido ou o email da conta.');
      }

      email = '258' + phone + '@pgrowth-events.vercel.app';
    }

    const configResponse = await fetch(API + '/pass?action=config', {
      cache: 'no-store'
    });
    const config = await configResponse.json().catch(() => ({}));

    if (!configResponse.ok || !config.supabaseUrl || !config.supabaseAnonKey) {
      throw new Error(config.error || 'Configuração de autenticação indisponível.');
    }

    const authResponse = await fetch(
      config.supabaseUrl.replace(/\/$/, '') + '/auth/v1/token?grant_type=password',
      {
        method: 'POST',
        headers: {
          apikey: config.supabaseAnonKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ email, password })
      }
    );

    const session = await authResponse.json().catch(() => ({}));

    if (!authResponse.ok || !session.access_token) {
      throw new Error(session.msg || session.message || session.error_description || session.error || 'Credenciais inválidas.');
    }

    window.PGrowthSession.save(session);
    output.textContent = 'Sessão iniciada. A verificar autorização administrativa...';
    await loadAll();

  } catch (error) {
    $('adminProtected').hidden = true;
    $('refresh').hidden = true;
    $('logout').hidden = true;
    $('adminLogin').hidden = false;
    output.textContent = error.status === 403
      ? 'Acesso recusado. Esta conta não está autorizada na administração PGrowth.'
      : (error.message || 'Não foi possível iniciar sessão.');
  } finally {
    button.disabled = false;
  }
});

$('refresh').addEventListener('click', () => {
  loadAll().catch(error => {
    $('adminLogin').hidden = false;
    $('adminProtected').hidden = true;
    $('refresh').hidden = true;
    $('logout').hidden = true;
    message(
      error.status === 403
        ? 'Acesso recusado. Esta conta não possui permissões administrativas.'
        : error.message + ' Entra na tua conta PGrowth.',
      'error'
    );
  });
});
$('logout').addEventListener('click', async () => {
  if (!confirm('Queres terminar a sessão PGrowth?')) return;
  try { await window.PGrowthSession?.logout?.(); } catch {}
  location.href = 'admin.html';
});

(async () => {
  try {
    await token();
    await loadAll();
  } catch (error) {
    $('adminLogin').hidden = false;
    $('adminProtected').hidden = true;
    $('refresh').hidden = true;
    $('logout').hidden = true;
    message(
      error.status === 403
        ? 'Acesso recusado. Esta conta não possui permissões administrativas.'
        : error.message + ' Acede primeiro à tua conta PGrowth.',
      'error'
    );
    $('passQueue').innerHTML = '<div class="empty">Sessão necessária.</div>';
    $('coachQueue').innerHTML = '<div class="empty">Sessão necessária.</div>';
    $('companyQueue').innerHTML = '<div class="empty">Sessão necessária.</div>';
    $('orderQueue').innerHTML = '<div class="empty">Sessão necessária.</div>';
  }
})();
})();
