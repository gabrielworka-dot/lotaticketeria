/**
 * LOTA — Plataforma de Ingressos e Comunidade
 * Inspirado em Tri.RS (marketplace) + Cheers (comunidade, promoters, cortesia)
 */

const express = require('express');
const bcrypt  = require('bcryptjs');
const crypto  = require('crypto');
const dns     = require('dns');
const jwt     = require('jsonwebtoken');
const fetch   = require('node-fetch');
const fs      = require('fs');
const path    = require('path');
const { v4: uuidv4 } = require('uuid');
const PDFDocument = require('pdfkit');
const QRCode  = require('qrcode');
const { Jimp } = require('jimp');
const speakeasy = require('speakeasy');

const app = express();
app.disable('x-powered-by'); // não revela "Express" no header de resposta — reduz informação útil pra atacante
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'role_dev_secret_change_in_prod';
const SUPORTE_WHATSAPP = process.env.SUPORTE_WHATSAPP || ''; // formato: 5511999998888 (só números, com DDI)
const SUPORTE_EMAIL = process.env.SUPORTE_EMAIL || '';
// Usado só em contextos sem uma requisição em andamento (como o job de limpeza abaixo), pra montar
// o link do PDF do ingresso no e-mail. Se não configurado, tenta adivinhar a partir do Railway.
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '');

// ── Criptografia de dados sensíveis em repouso (CPF) ──
// Usa AES-256-GCM (padrão da indústria). A chave deve ter 32 bytes em hexadecimal (64 caracteres) —
// gere uma com: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
// Isso protege o CPF salvo nos arquivos de dados mesmo que alguém tenha acesso direto ao Volume —
// o resto do sistema continua funcionando normalmente com o valor decifrado em memória.
const BUILD_ID = 'dre-v2.4'; // muda a cada atualização grande; o admin compara com o da tela pra avisar se faltou subir algum arquivo
const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || '';
// ROTAÇÃO DE CHAVE: ao trocar ENCRYPTION_KEY, coloque a chave ANTIGA em ENCRYPTION_KEY_OLD. Os dados cifrados com a
// chave antiga continuam legíveis (fallback) e são regravados com a chave NOVA logo no boot (ver "reencriptarDados").
// Depois de ver "✅ reencriptação concluída" no log, apague ENCRYPTION_KEY_OLD.
const ENCRYPTION_KEY_OLD = process.env.ENCRYPTION_KEY_OLD || '';
function criptografar(texto) {
  if (!ENCRYPTION_KEY || !texto || String(texto).startsWith('enc:')) return texto;
  try {
    const iv = crypto.randomBytes(12);
    const key = Buffer.from(ENCRYPTION_KEY, 'hex');
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    let encrypted = cipher.update(String(texto), 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag();
    return `enc:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
  } catch (e) { console.error('Erro ao criptografar dado:', e.message); return texto; }
}
function descriptografarComChave(valor, chaveHex) {
  const [, ivHex, authTagHex, encrypted] = String(valor).split(':');
  const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(chaveHex, 'hex'), Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
  let decrypted = decipher.update(encrypted, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}
function descriptografar(valor) {
  if (!valor || !String(valor).startsWith('enc:') || !ENCRYPTION_KEY) return valor;
  try { return descriptografarComChave(valor, ENCRYPTION_KEY); }
  catch (e) {
    if (ENCRYPTION_KEY_OLD) { try { return descriptografarComChave(valor, ENCRYPTION_KEY_OLD); } catch (e2) {} }
    console.error('Erro ao descriptografar dado (chave pode ter mudado):', e.message); return valor;
  }
}
// Cifra/decifra só o CPF dos pedidos e usuários — no momento exato de salvar/carregar do disco.
// O resto do código nunca precisa saber disso: em memória, o valor sempre está em texto puro.
function cifrarCpfPedidos(pedidos) {
  if (!ENCRYPTION_KEY) return pedidos;
  return pedidos.map(p => (p.comprador?.cpf && !String(p.comprador.cpf).startsWith('enc:'))
    ? { ...p, comprador: { ...p.comprador, cpf: criptografar(p.comprador.cpf) } } : p);
}
function decifrarCpfPedidos(pedidos) {
  return pedidos.map(p => (p.comprador?.cpf && String(p.comprador.cpf).startsWith('enc:'))
    ? { ...p, comprador: { ...p.comprador, cpf: descriptografar(p.comprador.cpf) } } : p);
}
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const ASAAS_WEBHOOK_TOKEN = process.env.ASAAS_WEBHOOK_TOKEN || '';
const MP_WEBHOOK_SECRET = process.env.MP_WEBHOOK_SECRET || '';
// Confirma que a notificação realmente veio do Mercado Pago — sem isso, qualquer pessoa poderia
// mandar um POST fingindo ser um pagamento aprovado. O MP manda a assinatura no header x-signature
// no formato "ts=...,v1=...", calculada com HMAC-SHA256 sobre um "manifesto" com id+request-id+ts.
// Documentação: https://www.mercadopago.com.br/developers/pt/docs/checkout-api-orders/optional-notifications
function verificarAssinaturaMp(req, dataId) {
  if (!MP_WEBHOOK_SECRET) return true; // sem o secret configurado, segue sem verificar (como já era)
  const xSignature = req.headers['x-signature'];
  const xRequestId = req.headers['x-request-id'];
  if (!xSignature || !dataId) return false;
  const partes = {};
  xSignature.split(',').forEach(p => { const [k, v] = p.split('='); if (k && v) partes[k.trim()] = v.trim(); });
  const { ts, v1 } = partes;
  if (!ts || !v1) return false;
  const manifesto = `id:${dataId};request-id:${xRequestId || ''};ts:${ts};`;
  const hashCalculado = crypto.createHmac('sha256', MP_WEBHOOK_SECRET).update(manifesto).digest('hex');
  // Comparação em tempo constante — evita vazar informação sobre o hash através do tempo de resposta.
  return hashCalculado.length === v1.length && crypto.timingSafeEqual(Buffer.from(hashCalculado), Buffer.from(v1));
}

// ── Security headers ──────────────────────────────────────
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // HSTS — força HTTPS em todas as visitas futuras (o navegador lembra por 1 ano)
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  // CSP — restringe de onde a página pode carregar scripts/imagens/etc, reduzindo bastante o risco
  // de um script malicioso injetado conseguir rodar. Listamos explicitamente todos os serviços
  // externos que a própria plataforma já usa (Mercado Pago, Google, QR Code, jsQR).
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    // Inclui os domínios de script dos pixels de rastreamento (Meta, Google Analytics/Ads, TikTok)
    // e do jsQR — sem isso, o CSP bloqueia silenciosamente esses scripts de carregar, mesmo que o
    // resto do código esteja certo (foi exatamente isso que quebrou os pixels antes).
    // O Card Payment Brick do Mercado Pago carrega recursos de VÁRIOS domínios além do sdk principal
    // (mlstatic.com pros arquivos do formulário, mercadolibre.com pra proteção antifraude, e também
    // o domínio "puro" mercadopago.com, sem nenhum subdomínio na frente — um *.mercadopago.com
    // com asterisco NÃO cobre o domínio sozinho, só cobre subdomínios dele) — faltando qualquer um
    // desses, o Brick falha silenciosamente ao montar.
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://sdk.mercadopago.com https://www.mercadopago.com https://mercadopago.com https://http2.mlstatic.com https://www.mercadolibre.com https://accounts.google.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://connect.facebook.net https://www.googletagmanager.com https://analytics.tiktok.com https://www.googleadservices.com https://googleads.g.doubleclick.net",
    "style-src 'self' 'unsafe-inline' https://http2.mlstatic.com https://www.mercadopago.com https://mercadopago.com https://fonts.googleapis.com https://accounts.google.com",
    "img-src 'self' data: https: blob:",
    "connect-src 'self' https://*.mlstatic.com https://api.mercadopago.com https://www.mercadopago.com https://mercadopago.com https://*.mercadopago.com https://http2.mlstatic.com https://www.mercadolibre.com https://*.mercadolibre.com https://api.asaas.com https://api-sandbox.asaas.com https://oauth2.googleapis.com https://accounts.google.com https://api.qrserver.com https://www.facebook.com https://connect.facebook.net https://www.google-analytics.com https://analytics.google.com https://region1.google-analytics.com https://analytics.tiktok.com",
    // Inclui o YouTube e o mercadolibre.com (usado pelo Brick pra verificação antifraude via iframe)
    "frame-src 'self' https://*.mlstatic.com https://*.mercadolibre.com https://sdk.mercadopago.com https://accounts.google.com https://*.mercadopago.com https://mercadopago.com https://www.mercadolibre.com https://www.youtube.com https://www.youtube-nocookie.com",
    "font-src 'self' data: https://http2.mlstatic.com https://fonts.gstatic.com",
  ].join('; '));
  next();
});

// ── Rate limiting ──────────────────────────────────────────
const rateLimits = new Map();
// IP REAL do cliente. No Railway o servidor fica atrás de um proxy: sem tratar isso, req.ip é o IP do
// PROXY (o mesmo pra todo mundo) — e todo limite "por IP" virava um limite da plataforma inteira somada:
// ex. "3 reenvios de código por minuto" valia pra TODOS os clientes juntos. O Railway sobrescreve o
// cabeçalho X-Real-IP com o IP verdadeiro (o cliente não consegue forjar esse), então usamos ele.
function ipDoCliente(req) {
  const real = String(req.headers['x-real-ip'] || '').trim();
  if (real && /^[0-9a-fA-F:.]{3,45}$/.test(real)) return real;
  return req.ip;
}
function rateLimit(windowMs = 60000, max = 30) {
  return (req, res, next) => {
    const key = ipDoCliente(req) + (req.path || '');
    const now = Date.now();
    const r = rateLimits.get(key) || { count: 0, start: now };
    if (now - r.start > windowMs) { r.count = 0; r.start = now; }
    r.count++;
    rateLimits.set(key, r);
    if (r.count > max) return res.status(429).json({ error: 'Muitas requisições. Aguarde um momento.' });
    next();
  };
}
setInterval(() => { const now = Date.now(); rateLimits.forEach((v,k) => { if (now - v.start > 120000) rateLimits.delete(k); }); }, 60000);

// ── Paths ─────────────────────────────────────────────────
// IMPORTANTE: os dados (eventos, usuários, pedidos) NÃO podem morar em /app — essa pasta é o
// próprio código da aplicação e é substituída inteira a cada novo deploy no Railway.
// Por isso usamos uma pasta separada (/data), que deve ser configurada como Volume persistente
// no Railway — veja instruções no README/conversa com o suporte.
const DATA_DIR = process.env.DATA_DIR || (fs.existsSync('/data') ? '/data' : path.join(__dirname, '..'));
if (!fs.existsSync(DATA_DIR)) { try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch(e) {} }
console.log(`[Lota] Usando DATA_DIR = ${DATA_DIR}${DATA_DIR === '/data' ? ' (Volume persistente detectado ✅)' : ' (⚠️ ATENÇÃO: sem Volume persistente configurado — dados podem ser perdidos em redeploys!)'}`);
const POSSIBLE_PUBLIC = [ path.join(__dirname, '../public'), path.join(process.cwd(), 'public'), '/app/public' ];
const PUBLIC_DIR = POSSIBLE_PUBLIC.find(p => { try { return fs.existsSync(path.join(p,'index.html')); } catch(e) { return false; }}) || path.join(__dirname,'../public');

// CORS explícito e restritivo — mesmo sem isso o navegador já bloqueia requisição cross-origin por
// padrão, mas deixamos isso DECLARADO (em vez de depender do comportamento implícito), pra nunca ser
// afrouxado sem querer numa mudança futura. Só o próprio domínio da Lota pode fazer requisições com
// credenciais; qualquer outro é recusado.
const ORIGENS_PERMITIDAS = [
  'https://www.lotaticketeria.com.br',
  'https://lotaticketeria.com.br',
];
app.use((req, res, next) => {
  const origem = req.headers.origin;
  if (origem && ORIGENS_PERMITIDAS.includes(origem)) {
    res.setHeader('Access-Control-Allow-Origin', origem);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: '10mb' }));

// Proteção contra "prototype pollution" — um tipo de ataque de injeção onde alguém manda um JSON
// com chaves especiais (__proto__, constructor, prototype) tentando corromper o comportamento
// interno do JavaScript em todo o servidor. Removemos essas chaves de qualquer requisição recebida,
// em qualquer nível de profundidade do objeto.
function removerChavesPerigosas(obj, profundidade = 0) {
  if (profundidade > 10 || obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) { obj.forEach(item => removerChavesPerigosas(item, profundidade + 1)); return obj; }
  for (const chave of ['__proto__', 'constructor', 'prototype']) {
    if (Object.prototype.hasOwnProperty.call(obj, chave)) delete obj[chave];
  }
  for (const k in obj) { if (Object.prototype.hasOwnProperty.call(obj, k)) removerChavesPerigosas(obj[k], profundidade + 1); }
  return obj;
}
app.use((req, res, next) => {
  if (req.body && typeof req.body === 'object') removerChavesPerigosas(req.body);
  next();
});
// HTML sempre revalidado: evita o navegador/CDN mostrar uma tela antiga depois de um deploy.
app.use(express.static(PUBLIC_DIR, { setHeaders: (res, f) => { if (f.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache'); } }));

function esc(s) { return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
// Datas no formato "AAAA-MM-DD" (sem hora) NÃO devem ser parseadas com `new Date(str)` puro —
// isso é interpretado como meia-noite UTC e, ao exibir no fuso do Brasil, "volta" um dia.
// Essa função monta a data usando os componentes locais, sem esse problema.
function parseDataLocal(dataStr) {
  if (!dataStr) return new Date();
  const [y, m, d] = String(dataStr).split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}
// Calcula o status "de exibição" pro produtor (Ativo/Finalizado/Cancelado/Rascunho) — NÃO troca o
// campo ev.status guardado (que continua só rascunho/publicado/cancelado); "Ativo" vs "Finalizado"
// é sempre calculado na hora, comparando a data do evento com agora. Assim, a transição é sempre
// automática e imediata, sem depender de nenhum job programado que poderia falhar ou atrasar.
function statusExibicaoEvento(ev) {
  if (ev.status === 'cancelado') return 'cancelado';
  if (ev.status === 'rascunho') return 'rascunho';
  const fimDoDia = new Date(parseDataLocal(ev.dataEvento).getTime() + 24 * 60 * 60 * 1000);
  return fimDoDia < new Date() ? 'finalizado' : 'ativo';
}
function sanitize(str, maxLen = 500) {
  if (typeof str !== 'string') return '';
  return str.trim().slice(0, maxLen).replace(/<[^>]*>/g, '');
}
// Imagens podem vir como URL normal ou como data URI base64 (upload direto) — precisa de limite bem maior
// Corta um texto respeitando o fim da última palavra completa (em vez de cortar no meio, tipo "...e
// dizem que é imp"), pra descrições de redes sociais/anúncios não ficarem com aparência quebrada —
// isso reduz a taxa de clique em campanhas de tráfego, já que o preview do anúncio parece malfeito.
function truncarPalavraCompleta(str, maxLen) {
  const limpo = sanitize(str, maxLen + 40); // margem extra pra ter de onde cortar sem perder conteúdo real
  if (limpo.length <= maxLen) return limpo;
  const cortado = limpo.slice(0, maxLen);
  const ultimoEspaco = cortado.lastIndexOf(' ');
  return (ultimoEspaco > maxLen * 0.6 ? cortado.slice(0, ultimoEspaco) : cortado).trim() + '…';
}
function sanitizeImagem(str) {
  if (typeof str !== 'string') return '';
  const v = str.trim();
  // Aumentado de 2MB pra 4MB — o banner largo (item novo, resolução mais alta pro carrossel) podia
  // facilmente passar do limite antigo, e como isso corta a string no meio (não rejeita com erro),
  // ficaria uma imagem corrompida/quebrada em vez de só uma imagem menor. Com mais folga, evita isso.
  if (v.startsWith('data:image/')) return v.slice(0, 4_000_000);
  return v.slice(0, 500).replace(/<[^>]*>/g, '');
}
function slugify(str) {
  return String(str || '')
    .toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 50) || 'item';
}
function gerarSlugUnico(nome, existentes) {
  const base = slugify(nome);
  let slug = base;
  let i = 1;
  while (existentes.includes(slug)) { slug = base + '-' + (++i); }
  return slug;
}
function gerarCodigoTicket() {
  // Math.random() não é criptograficamente seguro (pode, em teoria, ser previsível) — usa
  // crypto.randomBytes pra todo o código, não só a parte do UUID, fechando essa brecha por completo.
  const sufixo = crypto.randomBytes(3).toString('hex').toUpperCase(); // 6 caracteres hex, aleatoriedade forte
  return 'RL-' + uuidv4().split('-')[0].toUpperCase() + '-' + sufixo;
}
// Detecta quantas PESSOAS um lote admite, pelo nome (não temos campo estruturado pra isso ainda).
// "Duplo" admite 2, "Quádruplo/Quadruplo" admite 4 — cada pessoa recebe seu próprio ingresso com
// QR Code individual, mesmo comprados juntos numa única unidade do lote.
function pessoasPorUnidadeLote(nomeLote) {
  const nome = (nomeLote || '').toLowerCase();
  if (/qu[aá]druplo|quadrupla/.test(nome)) return 4;
  if (/\bduplo\b|\bdupla\b/.test(nome)) return 2;
  return 1;
}
// O código interno de um assento (seja do mapa em grade ou das zonas desenhadas sobre imagem) é
// baseado em UUID por baixo dos panos — não faz sentido nenhum mostrar isso pro comprador ou pro
// produtor. Essa função traduz o código interno pra um texto legível tipo "Plateia — Fileira A,
// Assento 3" (grade) ou "Plateia — Assento 3" (zona), calculado uma única vez na hora de gerar o
// ingresso e guardado junto, pra nunca precisar recalcular depois (mesmo que o mapa mude).
function assentoParaExibicao(codigoAssento, ev) {
  if (!codigoAssento) return '';
  const zona = (ev.mapaVenueZonas || []).find(z => z.id === codigoAssento);
  if (zona) return `${zona.label} — Assento ${zona.numero}`;
  const ultimoSegmento = codigoAssento.split('-').pop();
  if (/^[A-Za-z]\d+$/.test(ultimoSegmento)) {
    const setorId = codigoAssento.slice(0, codigoAssento.length - ultimoSegmento.length - 1);
    const setor = (ev.mapaAssentos?.setores || []).find(s => s.id === setorId);
    const fileira = ultimoSegmento[0];
    const numero = ultimoSegmento.slice(1);
    return setor ? `${setor.nome} — Fileira ${fileira}, Assento ${numero}` : `Fileira ${fileira}, Assento ${numero}`;
  }
  return codigoAssento; // fallback — não deveria acontecer, mas evita mostrar vazio
}
function gerarCodigoPromoter() {
  return Math.random().toString(36).slice(2, 8).toUpperCase();
}
// Extrai o ID de um vídeo do YouTube a partir de qualquer formato de link comum
function extrairYoutubeId(url) {
  if (!url || typeof url !== 'string') return '';
  const m = url.match(/(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
  return m ? m[1] : '';
}

// ── Database (usuários) ───────────────────────────────────
const DB_FILE = path.join(DATA_DIR, 'db.json');
function loadDB() {
  try {
    if (fs.existsSync(DB_FILE)) {
      const dados = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      if (dados.users) dados.users = dados.users.map(u => (u.cpfCnpj && String(u.cpfCnpj).startsWith('enc:')) ? { ...u, cpfCnpj: descriptografar(u.cpfCnpj) } : u);
      return dados;
    }
  } catch(e) {}
  return {
    users: [{
      id: 'admin-001', nome: 'Administrador', email: 'admin@role.com',
      senha: bcrypt.hashSync('admin123', 12),
      isAdmin: true, ativo: true, isOrganizador: true, organizadorSlug: 'role-admin',
      bio: '', avatarUrl: '', bannerUrl: '', redesSociais: {},
      createdAt: new Date().toISOString()
    }],
    ticketSlugs: {}, marketplaceFeePercent: 10, loginAttempts: {}
  };
}
function saveDB(d) {
  const paraSalvar = ENCRYPTION_KEY && d.users
    ? { ...d, users: d.users.map(u => (u.cpfCnpj && !String(u.cpfCnpj).startsWith('enc:')) ? { ...u, cpfCnpj: criptografar(u.cpfCnpj) } : u) }
    : d;
  fs.writeFile(DB_FILE, JSON.stringify(paraSalvar, null, 2), (err) => { if (err) console.error('Erro ao salvar db.json:', err.message); });
}
let db = loadDB();
if (!db.loginAttempts) db.loginAttempts = {};
if (!db.ticketSlugs) db.ticketSlugs = {};
if (db.marketplaceFeePercent === undefined) db.marketplaceFeePercent = 10;
// Premissas do DRE (editáveis na tela Financeiro). Padrões = tabela pública do Asaas; o valor REAL de cada pedido é guardado pelo webhook (asaasPagamentos).
const DRE_CONFIG_PADRAO = { versao: 2, gatewayCartaoAvistaPercent: 2.99, impostoReceitaPercent: 6, gatewayPixPercent: 0, gatewayPixFixo: 2.15, gatewayCartaoPercent: 3.49, gatewayCartaoFixo: 0.49, gatewayBoletoPercent: 0, gatewayBoletoFixo: 2.15, gatewayOutroPercent: 0, gatewayOutroFixo: 2.15, impostoLucroPercent: 0, gatewayPixMpPercent: 0.99, gatewayPixMpFixo: 0, gatewayCartaoMpPercent: 4.98 };
// v1 usava taxas de PIX em % (modelo do Mercado Pago), que não vale pro Asaas. Se o admin nunca alterou os
// valores da v1, trocamos pelos padrões do Asaas; se alterou, respeitamos e só marcamos como v2.
const DRE_CONFIG_V1 = { impostoReceitaPercent: 6, gatewayPixPercent: 0.99, gatewayPixFixo: 0, gatewayCartaoPercent: 3.49, gatewayCartaoFixo: 0.49, gatewayBoletoPercent: 0, gatewayBoletoFixo: 1.99, gatewayOutroPercent: 2, gatewayOutroFixo: 0, impostoLucroPercent: 0 };
if (!db.dreConfig) db.dreConfig = { ...DRE_CONFIG_PADRAO };
if (db.dreConfig.gatewayCartaoAvistaPercent === undefined) db.dreConfig.gatewayCartaoAvistaPercent = 2.99; // cartão à vista no Asaas (parcelado usa gatewayCartaoPercent)
// Tarifas do Mercado Pago (estimativa; o valor REAL de cada pedido vem do próprio pagamento: net_received_amount)
if (db.dreConfig.gatewayPixMpPercent === undefined) db.dreConfig.gatewayPixMpPercent = 0.99;
if (db.dreConfig.gatewayPixMpFixo === undefined) db.dreConfig.gatewayPixMpFixo = 0;
if (db.dreConfig.gatewayCartaoMpPercent === undefined) db.dreConfig.gatewayCartaoMpPercent = 4.98;
// Roteamento do PIX: com o Asaas como provedor principal, PIX de pedidos abaixo do limite (total cobrado, em R$) sai pelo Mercado Pago, que cobra % em vez de valor fixo.
if (!db.roteamentoPix) db.roteamentoPix = { ativo: false, limiteTotal: 180 };
// Taxa de pagamento repassada ao COMPRADOR no checkout do Asaas (o Asaas não repassa juros sozinho). Desligada por padrão.
if (!db.taxaPagamentoConfig) db.taxaPagamentoConfig = { ativo: false, pix: false, boleto: false, cartaoAvista: false, cartaoParcelado: true };
if (!db.dreConfig.versao) {
  const intacta = Object.keys(DRE_CONFIG_V1).every(k => db.dreConfig[k] === DRE_CONFIG_V1[k]);
  db.dreConfig = intacta ? { ...DRE_CONFIG_PADRAO } : { ...db.dreConfig, versao: 2 };
  saveDB(db);
}
if (db.provedorPagamento === undefined) db.provedorPagamento = 'mercadopago'; // 'mercadopago' | 'asaas'
console.log(`✅ Banco carregado: ${db.users.length} usuário(s)`);

// ── Coleções em arquivo (eventos, pedidos, posts, follows) ──
function loadColecao(nome) {
  try { const f = path.join(DATA_DIR, nome + '.json'); if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8')); } catch(e) {}
  return [];
}
function saveColecao(nome, arr) { fs.writeFile(path.join(DATA_DIR, nome + '.json'), JSON.stringify(arr), (err) => { if (err) console.error(`Erro ao salvar ${nome}.json:`, err.message); }); }
// Versão síncrona — usada só no momento mais crítico (criação de um pedido novo), garantindo que o
// registro esteja de verdade gravado em disco ANTES de responder ao comprador e ele ser redirecionado
// pro provedor de pagamento. Sem isso, existia uma janela pequena (mas real) onde, se o servidor
// reiniciasse bem nesse intervalo, o pedido podia se perder mesmo com o pagamento sendo concluído
// normalmente do lado do Asaas/Mercado Pago — explicando pedidos que "sumiam" sem nenhum rastro.
function saveColecaoSync(nome, arr) {
  try { fs.writeFileSync(path.join(DATA_DIR, nome + '.json'), JSON.stringify(arr)); return true; }
  catch (e) { console.error(`Erro ao salvar ${nome}.json (síncrono):`, e.message); return false; }
}
function persistPedidosSync() { return saveColecaoSync('pedidos', cifrarCpfPedidos(PEDIDOS)); }
let EVENTOS  = loadColecao('eventos');
let PEDIDOS  = decifrarCpfPedidos(loadColecao('pedidos'));
let MENSAGENS = loadColecao('mensagens');
let CONSUMOS_BAR = loadColecao('consumos_bar');
function persistConsumosBar() { saveColecao('consumos_bar', CONSUMOS_BAR); }
let AUDITORIA = loadColecao('auditoria');
function persistAuditoria() { saveColecao('auditoria', AUDITORIA); }
// Registra uma ação sensível feita por um admin — quem, o quê, quando. Útil pra investigar depois
// se algo inesperado acontecer (reembolso indevido, edição de dados, etc). Nunca bloqueia a ação
// em si — só guarda o registro em paralelo, silenciosamente.
function registrarAuditoria(user, acao, detalhes) {
  try {
    AUDITORIA.push({ id: uuidv4(), userId: user.id, userNome: user.nome, userEmail: user.email, acao, detalhes: detalhes || {}, createdAt: new Date().toISOString() });
    if (AUDITORIA.length > 5000) AUDITORIA = AUDITORIA.slice(-5000); // evita crescer sem limite
    persistAuditoria();
  } catch (e) { console.error('Erro ao registrar auditoria:', e.message); }
}
function persistMensagens() { saveColecao('mensagens', MENSAGENS); }
let FOLLOWS  = loadColecao('follows');
let ADIANTAMENTOS = loadColecao('adiantamentos');
// Clube de assinantes — planos mensais com benefícios (cortesia por mês, desconto, acesso
// antecipado), inspirado no modelo usado por casas de show/artistas com clube de fãs.
let PLANOS = loadColecao('planos');
let ASSINATURAS = loadColecao('assinaturas');
// Despesas da PRÓPRIA plataforma (infraestrutura, marketing, pessoal, etc.) — alimentam o DRE do admin.
let DESPESAS_PLAT = loadColecao('despesas_plataforma');
function persistDespesasPlat() { saveColecao('despesas_plataforma', DESPESAS_PLAT); }
function persistEventos() { saveColecao('eventos', EVENTOS); }
function persistPedidos() { saveColecao('pedidos', cifrarCpfPedidos(PEDIDOS)); }
function persistFollows() { saveColecao('follows', FOLLOWS); }
function persistAdiantamentos() { saveColecao('adiantamentos', ADIANTAMENTOS); }
function persistPlanos() { saveColecao('planos', PLANOS); }
function persistAssinaturas() { saveColecao('assinaturas', ASSINATURAS); }

// ── Auth helpers ──────────────────────────────────────────
function auth(req, res, next) {
  const token = (req.headers['authorization'] || '').replace('Bearer ', '').trim();
  if (!token) return res.status(401).json({ error: 'Token não enviado.' });
  try {
    const dec = jwt.verify(token, JWT_SECRET);
    const user = db.users.find(u => u.id === dec.id);
    if (!user) return res.status(401).json({ error: 'Sessão inválida.' });
    if (user.ativo === false) return res.status(403).json({ error: 'Esta conta foi desativada.' });
    // Sessões emitidas ANTES de um "encerrar todas as sessões" (global ou da conta) deixam de valer.
    const emitidoEm = (dec.iat || 0) * 1000;
    if ((db.sessoesInvalidasAntesDe && emitidoEm < db.sessoesInvalidasAntesDe) || (user.sessoesInvalidasAntesDe && emitidoEm < user.sessoesInvalidasAntesDe)) {
      return res.status(401).json({ error: 'Sessão encerrada. Entre novamente.' });
    }
    req.user = user;
    next();
  } catch(e) { return res.status(401).json({ error: 'Token inválido ou expirado.' }); }
}
function organizadorOnly(req, res, next) {
  if (!req.user.isOrganizador) return res.status(403).json({ error: 'Apenas organizadores podem acessar isso.' });
  next();
}
function organizadorOuColaborador(req, res, next) {
  // Bug corrigido: essa checagem só reconhecia o sistema antigo (colaboradorDe, vínculo com TODOS
  // os eventos de um produtor) — quem foi adicionado só a um evento específico (sistema novo) nunca
  // passava daqui, e a plataforma aparecia vazia mesmo com o acesso concedido corretamente.
  const ehColaboradorDeAlgumEvento = EVENTOS.some(e => (e.colaboradoresIds || []).includes(req.user.id) || (e.colaboradoresScannerIds || []).includes(req.user.id));
  if (!req.user.isOrganizador && !req.user.colaboradorDe && !ehColaboradorDeAlgumEvento) {
    return res.status(403).json({ error: 'Acesso restrito a produtores e sua equipe.' });
  }
  next();
}
function adminOnly(req, res, next) {
  if (!req.user.isAdmin) return res.status(403).json({ error: 'Acesso restrito.' });
  next();
}
// Nunca devolve segredos ao navegador. O código de verificação de e-mail ficava aqui dentro e vazava
// na resposta do cadastro e de qualquer chamada autenticada — dava pra "confirmar" um e-mail sem nunca
// abrir a caixa de entrada, anulando a verificação.
function safe(u) { const { senha, twoFactorSecret, twoFactorSecretPendente, emailVerificacaoCodigo, emailVerificacaoExpira, emailVerificacaoTentativas, emailVerificacaoEnvioStatus, emailVerificacaoUltimoEnvioEm, ...r } = u; return r; }
function eventoDoUsuario(eventoId, userId) {
  const ev = EVENTOS.find(e => e.id === eventoId);
  if (!ev || ev.organizadorId !== userId) return null;
  return ev;
}
// Usado só em rotas de LEITURA — permite dono do evento, colaborador adicionado NESSE evento
// específico, ou (compatibilidade com quem já foi adicionado do jeito antigo) colaborador geral
// do produtor. NÃO inclui quem só tem acesso de scanner (essa pessoa não deve ver o evento completo
// — só a tela dedicada de check-in, controlada por eventoAcessivelParaCheckin).
function eventoVisivelPara(eventoId, user) {
  const ev = EVENTOS.find(e => e.id === eventoId);
  if (!ev) return null;
  if (user.isAdmin) return ev;
  if (ev.organizadorId === user.id) return ev;
  if ((ev.colaboradoresIds || []).includes(user.id)) return ev;
  if (user.colaboradorDe && ev.organizadorId === user.colaboradorDe) return ev; // compatibilidade
  return null;
}
// Quem pode usar o SCANNER desse evento — inclui todo mundo que já pode ver o evento completo
// (dono, colaborador padrão), MAIS quem foi adicionado só com acesso de scanner especificamente.
// Essa é a checagem usada pela tela dedicada de check-in (separada do resto do painel).
function eventoAcessivelParaCheckin(eventoId, user) {
  const ev = eventoVisivelPara(eventoId, user);
  if (ev) return ev;
  const evBruto = EVENTOS.find(e => e.id === eventoId);
  if (evBruto && (evBruto.colaboradoresScannerIds || []).includes(user.id)) return evBruto;
  return null;
}

// ════════════════════════════════════════════════════════
// AUTH
// ════════════════════════════════════════════════════════
app.post('/api/auth/registro', rateLimit(60000, 20), async (req, res) => {
  const nome = sanitize(req.body.nome || '', 100);
  const email = sanitize(req.body.email || '', 150).toLowerCase();
  const senha = (req.body.senha || '').slice(0, 200);
  const ehProdutor = req.body.tipo === 'produtor';
  const nomePublicoInformado = sanitize(req.body.nomePublico || '', 100);
  const cpfCnpj = sanitize(req.body.cpfCnpj || '', 20).replace(/[^\d]/g, '');
  const tipoDocumento = req.body.tipoDocumento === 'cnpj' ? 'cnpj' : 'cpf';
  const codigoIndicacaoUsado = sanitize(req.body.codigoIndicacao || '', 12).toUpperCase();
  if (!nome || !email || !senha) return res.status(400).json({ error: 'Preencha todos os campos.' });
  if (senha.length < 6) return res.status(400).json({ error: 'Senha deve ter pelo menos 6 caracteres.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'E-mail inválido.' });
  if (ehProdutor && !nomePublicoInformado) return res.status(400).json({ error: 'Nome público obrigatório para produtores.' });
  if (ehProdutor && !cpfCnpj) return res.status(400).json({ error: 'CPF ou CNPJ obrigatório para produtores.' });
  if (db.users.find(u => u.email === email)) return res.status(400).json({ error: 'Este e-mail já tem cadastro. Entre com sua senha ou toque em "Esqueci minha senha".', contaExistente: true });
  // Pega erro de digitação ("gmial.com", ".con") e domínio que não existe ANTES de criar a conta — senão
  // o código de confirmação vai pra um endereço que não existe, e a pessoa fica esperando pra sempre.
  const validacaoEmail = await validarEmailParaCadastro(email);
  if (!validacaoEmail.ok) return res.status(400).json({ error: validacaoEmail.mensagem, sugestao: validacaoEmail.sugestao });
  const slugsExistentes = db.users.filter(u => u.organizadorSlug).map(u => u.organizadorSlug);
  let indicadoPor = null;
  if (codigoIndicacaoUsado) {
    const quemIndicou = db.users.find(u => u.codigoIndicacao === codigoIndicacaoUsado);
    if (quemIndicou) indicadoPor = quemIndicou.id;
  }
  const user = {
    id: uuidv4(), nome, email, senha: bcrypt.hashSync(senha, 12),
    isAdmin: false, ativo: true, emailVerificado: false, verificado: false, colaboradorDe: null,
    isOrganizador: ehProdutor,
    nomePublico: ehProdutor ? nomePublicoInformado : '',
    organizadorSlug: ehProdutor ? gerarSlugUnico(nomePublicoInformado, slugsExistentes) : '',
    cpfCnpj: ehProdutor ? cpfCnpj : '', tipoDocumento: ehProdutor ? tipoDocumento : '',
    pagamentoInfo: { chavePix: '', tipoChavePix: '', nomeTitular: '', nomeBanco: '', numeroAgencia: '', tipoConta: '' },
    bio: '', avatarUrl: '', bannerUrl: '', redesSociais: {},
    codigoIndicacao: gerarCodigoIndicacaoUnico(), indicadoPor, saldoCredito: 0, boasVindasCreditoConcedido: false,
    createdAt: new Date().toISOString()
  };
  db.users.push(user); saveDB(db);
  const token = jwt.sign({ id: user.id }, JWT_SECRET, { expiresIn: '30d' });
  // Espera o resultado do envio (no máximo 6s) pra responder com a verdade: antes o envio era
  // "dispare e esqueça" — se o e-mail falhasse, a tela dizia "enviamos" do mesmo jeito.
  const emailEnviado = await Promise.race([
    enviarCodigoVerificacao(user).catch(() => false),
    new Promise(r => setTimeout(() => r(null), 6000)) // null = demorou, resultado ainda desconhecido
  ]);
  res.status(201).json({ token, user: safe(user), emailEnviado });
});
function gerarCodigoIndicacaoUnico() {
  let codigo;
  do { codigo = Math.random().toString(36).slice(2, 8).toUpperCase(); } while (db.users.find(u => u.codigoIndicacao === codigo));
  return codigo;
}

// Login/cadastro com Google — confirma o token direto com o Google (sem precisar de biblioteca
// própria de verificação de JWT), e cria ou reconhece a conta pelo e-mail automaticamente.
app.post('/api/auth/google', rateLimit(60000, 20), async (req, res) => {
  const { credential } = req.body;
  if (!credential) return res.status(400).json({ error: 'Token do Google ausente.' });
  if (!GOOGLE_CLIENT_ID) return res.status(500).json({ error: 'Login com Google não está configurado no servidor.' });
  try {
    const verResp = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
    const verData = await verResp.json();
    if (!verResp.ok || verData.aud !== GOOGLE_CLIENT_ID) {
      return res.status(401).json({ error: 'Token do Google inválido.' });
    }
    if (verData.email_verified !== 'true' && verData.email_verified !== true) {
      return res.status(401).json({ error: 'E-mail do Google não verificado.' });
    }
    const email = sanitize(verData.email || '', 150).toLowerCase();
    let user = db.users.find(u => u.email === email);
    if (!user) {
      user = {
        id: uuidv4(), nome: sanitize(verData.name || email.split('@')[0], 100), email,
        senha: bcrypt.hashSync(uuidv4(), 12), // senha aleatória — essa conta só entra via Google
        isAdmin: false, ativo: true, emailVerificado: true, verificado: false, colaboradorDe: null,
        isOrganizador: false, nomePublico: '', organizadorSlug: '', cpfCnpj: '', tipoDocumento: '',
        pagamentoInfo: { chavePix: '', tipoChavePix: '', nomeTitular: '', nomeBanco: '', numeroAgencia: '', tipoConta: '' },
        bio: '', avatarUrl: '', bannerUrl: '', redesSociais: {}, contaGoogle: true,
        codigoIndicacao: gerarCodigoIndicacaoUnico(), indicadoPor: null, saldoCredito: 0, boasVindasCreditoConcedido: false,
        createdAt: new Date().toISOString()
      };
      db.users.push(user); saveDB(db);
    } else if (user.ativo === false) {
      return res.status(403).json({ error: 'Esta conta foi desativada. Entre em contato com o suporte.' });
    }
    if (user.twoFactorAtivo) {
      const preAuthToken = jwt.sign({ id: user.id, tipo: 'pre2fa' }, JWT_SECRET, { expiresIn: '5m' });
      return res.json({ precisa2FA: true, preAuthToken });
    }
    const token = jwt.sign({ id: user.id }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, user: safe(user) });
  } catch (e) { res.status(500).json({ error: 'Erro ao verificar login do Google: ' + e.message }); }
});

// ═══ VERIFICAÇÃO DE E-MAIL ═══════════════════════════════════════════════
// O comprador digita um código de 6 dígitos na própria tela do checkout pra confirmar que o e-mail é
// válido de verdade, antes de finalizar a compra — evita o problema de alguém digitar o e-mail errado
// sem perceber e depois não encontrar o ingresso (nem por e-mail, nem em "Meus Ingressos").
const MAX_TENTATIVAS_CODIGO = 5;
const INTERVALO_REENVIO_CODIGO_MS = 20000; // mínimo entre dois envios pra mesma conta
// Quantos segundos faltam pra essa conta poder pedir outro envio — o servidor informa e o botão da tela
// mostra a contagem, em vez de parecer clicável e dar erro.
function segundosAteReenvio(user) {
  const desde = Date.now() - new Date(user.emailVerificacaoUltimoEnvioEm || 0).getTime();
  return Math.max(0, Math.ceil((INTERVALO_REENVIO_CODIGO_MS - desde) / 1000));
}
const MSG_FALHA_ENVIO_EMAIL = 'Não conseguimos enviar o e-mail agora. Confira se o endereço está certo (use "E-mail errado? Corrigir") ou tente de novo em alguns minutos. Se continuar, fale com a gente pelo WhatsApp.';

// Erros de digitação comuns em provedores grandes — domínios que ninguém usa de verdade.
const DOMINIOS_COM_ERRO_COMUM = {
  'gmial.com': 'gmail.com', 'gmai.com': 'gmail.com', 'gamil.com': 'gmail.com', 'gmail.con': 'gmail.com', 'gmail.cm': 'gmail.com',
  'gmail.co': 'gmail.com', 'gmail.om': 'gmail.com', 'gmail.vom': 'gmail.com', 'gnail.com': 'gmail.com', 'gmaill.com': 'gmail.com',
  'gmil.com': 'gmail.com', 'gmal.com': 'gmail.com', 'gmeil.com': 'gmail.com', 'gmail.comm': 'gmail.com', 'gimail.com': 'gmail.com',
  'hotmial.com': 'hotmail.com', 'hotmai.com': 'hotmail.com', 'hotmail.con': 'hotmail.com', 'hotmal.com': 'hotmail.com', 'hotnail.com': 'hotmail.com',
  'hormail.com': 'hotmail.com', 'hotmaill.com': 'hotmail.com', 'hotmil.com': 'hotmail.com', 'hotmail.co': 'hotmail.com',
  'outlok.com': 'outlook.com', 'outlook.con': 'outlook.com', 'outloo.com': 'outlook.com', 'outllook.com': 'outlook.com', 'outlook.co': 'outlook.com',
  'yaho.com': 'yahoo.com', 'yahooo.com': 'yahoo.com', 'yahoo.con': 'yahoo.com', 'yahho.com': 'yahoo.com', 'yhoo.com': 'yahoo.com',
  'icloud.con': 'icloud.com', 'iclod.com': 'icloud.com', 'icoud.com': 'icloud.com', 'icloud.co': 'icloud.com',
};
// Finais que não existem como domínio de verdade (digitação no teclado) — viram ".com".
const TLDS_COM_ERRO = { con: 'com', vom: 'com', xom: 'com', cim: 'com', coom: 'com', comm: 'com', cmo: 'com', ocm: 'com', c0m: 'com' };
function sugerirCorrecaoEmail(email) {
  const [usuario, dominio] = String(email).split('@');
  if (!usuario || !dominio) return null;
  if (DOMINIOS_COM_ERRO_COMUM[dominio]) return `${usuario}@${DOMINIOS_COM_ERRO_COMUM[dominio]}`;
  const partes = dominio.split('.');
  const tld = partes[partes.length - 1];
  if (TLDS_COM_ERRO[tld]) { partes[partes.length - 1] = TLDS_COM_ERRO[tld]; return `${usuario}@${partes.join('.')}`; }
  return null;
}
// Domínio recebe e-mail? Só diz "não" quando o DNS responde DEFINITIVAMENTE que não (domínio inexistente
// ou sem servidor de e-mail). Qualquer falha de rede/DNS/timeout NÃO bloqueia o cadastro de ninguém.
async function dominioRecebeEmail(dominio, resolver = dns.promises, limiteMs = 3000) {
  const comLimite = (p) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), limiteMs))]);
  try {
    const mx = await comLimite(resolver.resolveMx(dominio));
    if (mx && mx.some(r => r.exchange && r.exchange !== '.')) return true;
    if (mx && mx.length) return false; // MX nulo ("."): o domínio declara que não recebe e-mail
  } catch (e) {
    if (e.code === 'ENOTFOUND') return false;
    if (e.code !== 'ENODATA') return true;
  }
  // Sem MX, o padrão do e-mail manda tentar o endereço (A/AAAA) do próprio domínio.
  for (const tentar of [() => resolver.resolve4(dominio), () => resolver.resolve6(dominio)]) {
    try { const r = await comLimite(tentar()); if (r && r.length) return true; }
    catch (e) { if (e.code !== 'ENODATA' && e.code !== 'ENOTFOUND') return true; }
  }
  return false;
}
async function validarEmailParaCadastro(email, resolver) {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 150 || /\.\./.test(email) || /^\./.test(email) || /\.@/.test(email)) return { ok: false, mensagem: 'E-mail inválido.' };
  const sugestao = sugerirCorrecaoEmail(email);
  if (sugestao) return { ok: false, mensagem: `Esse e-mail parece ter um erro de digitação. Você quis dizer ${sugestao}?`, sugestao };
  const dominio = email.split('@')[1];
  if (!(await dominioRecebeEmail(dominio, resolver))) return { ok: false, mensagem: `O domínio "${dominio}" não parece existir ou não recebe e-mails. Confira se o endereço está certo.` };
  return { ok: true };
}
function codigoVerificacaoAtivo(user) {
  return !!(user.emailVerificacaoCodigo && user.emailVerificacaoExpira
    && new Date(user.emailVerificacaoExpira).getTime() > Date.now() + 60000 // com pelo menos 1 min de vida
    && (user.emailVerificacaoTentativas || 0) < MAX_TENTATIVAS_CODIGO);
}
// Se já existe um código ainda válido, REENVIA O MESMO (não troca por um novo): quando o e-mail demora a
// chegar e a pessoa pede reenvio, os e-mails antigos continuam valendo — antes cada reenvio invalidava o
// anterior, e quem usava o primeiro e-mail (que chegou atrasado) tomava "código incorreto".
async function enviarCodigoVerificacao(user, opcoes = {}) {
  if (!codigoVerificacaoAtivo(user) || opcoes.forcarNovo) {
    user.emailVerificacaoCodigo = String(crypto.randomInt(100000, 1000000)); // criptograficamente seguro
    user.emailVerificacaoTentativas = 0;
  }
  const codigo = user.emailVerificacaoCodigo;
  user.emailVerificacaoExpira = new Date(Date.now() + 15 * 60000).toISOString(); // 15 minutos a partir deste envio
  user.emailVerificacaoEnvioStatus = 'pendente';
  user.emailVerificacaoUltimoEnvioEm = new Date().toISOString();
  saveDB(db);
  const base = PUBLIC_BASE_URL || 'https://www.lotaticketeria.com.br';
  const html = `<div style="background:#0F0E0C;padding:32px 20px;font-family:Arial,sans-serif;color:#F0EDE8;"><div style="max-width:480px;margin:0 auto;">
    <div style="margin-bottom:20px;"><img src="${base}/logo-header.png" alt="Lota" height="28" style="vertical-align:middle;margin-right:8px"><span style="font-size:20px;font-weight:800;color:#C47B14;vertical-align:middle;">Lota</span></div>
    <h2 style="font-size:18px;margin-bottom:12px;">Confirme seu e-mail</h2>
    <p style="font-size:13px;color:#A09880;margin-bottom:20px;">Olá ${esc(user.nome)}! Use o código abaixo pra confirmar seu e-mail na Lota. Ele vale por 15 minutos.</p>
    <div style="background:#1E1C18;border:1.5px solid #2A2822;border-radius:12px;padding:20px;text-align:center;margin-bottom:20px;">
      <span style="font-size:32px;font-weight:900;letter-spacing:8px;color:#E8961A;">${codigo}</span>
    </div>
    <p style="font-size:12px;color:#A09880;margin-bottom:14px;">Digite esse código na tela em que você criou sua conta.</p>
    <p style="font-size:11px;color:#605848;">Se não foi você quem se cadastrou, ignore este e-mail.</p>
    </div></div>`;
  const texto = `Lota — confirme seu e-mail\n\nOlá ${user.nome}! Seu código de confirmação é: ${codigo}\n\nEle vale por 15 minutos. Digite esse código na tela em que você criou sua conta.\n\nSe não foi você quem se cadastrou, ignore este e-mail.`;
  const ok = await enviarEmailGenerico(user.email, `${codigo} é o seu código de confirmação — Lota`, html, { text: texto });
  user.emailVerificacaoEnvioStatus = ok ? 'ok' : 'falhou';
  saveDB(db);
  return ok;
}


app.post('/api/auth/login', rateLimit(60000, 10), (req, res) => {
  const email = sanitize(req.body.email || '', 150).toLowerCase();
  const senha = (req.body.senha || '').slice(0, 200);
  const ip = ipDoCliente(req);
  const attempts = db.loginAttempts[ip] || { count: 0, lastAttempt: 0 };
  const now = Date.now();
  if (attempts.count >= 5 && now - attempts.lastAttempt < 300000) return res.status(429).json({ error: 'Muitas tentativas. Aguarde 5 minutos.' });
  const user = db.users.find(u => u.email === email);
  if (!user || !bcrypt.compareSync(senha, user.senha)) {
    db.loginAttempts[ip] = { count: (attempts.count || 0) + 1, lastAttempt: now }; saveDB(db);
    return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
  }
  if (user.ativo === false) return res.status(403).json({ error: 'Esta conta foi desativada. Entre em contato com o suporte.' });
  delete db.loginAttempts[ip]; saveDB(db);
  // Conta com 2FA ativo — não libera o token final ainda, exige o código do autenticador
  if (user.twoFactorAtivo) {
    const preAuthToken = jwt.sign({ id: user.id, tipo: 'pre2fa' }, JWT_SECRET, { expiresIn: '5m' });
    return res.json({ precisa2FA: true, preAuthToken });
  }
  const token = jwt.sign({ id: user.id }, JWT_SECRET, { expiresIn: '30d' });
  // Admin é o acesso de maior privilégio do sistema — sem forçar a ativação (pra não arriscar
  // travar o próprio admin fora da conta caso algo dê errado no fluxo de configuração), pelo menos
  // avisamos com destaque e registramos no log de auditoria toda vez que isso acontece sem 2FA.
  const avisoSeguranca2FA = !!(user.isAdmin && !user.twoFactorAtivo);
  if (avisoSeguranca2FA) registrarAuditoria(user, 'login_admin_sem_2fa', { ip: ipDoCliente(req) });
  res.json({ token, user: safe(user), avisoSeguranca2FA });
});

app.post('/api/auth/2fa/verificar-login', rateLimit(60000, 10), (req, res) => {
  const { preAuthToken, codigo } = req.body;
  if (!preAuthToken || !codigo) return res.status(400).json({ error: 'Dados incompletos.' });
  let dec;
  try { dec = jwt.verify(preAuthToken, JWT_SECRET); } catch(e) { return res.status(401).json({ error: 'Sessão expirada. Faça login novamente.' }); }
  if (dec.tipo !== 'pre2fa') return res.status(400).json({ error: 'Token inválido.' });
  const user = db.users.find(u => u.id === dec.id);
  if (!user || !user.twoFactorAtivo || !user.twoFactorSecret) return res.status(400).json({ error: 'Autenticação em duas etapas não está ativa.' });
  const valido = speakeasy.totp.verify({ secret: user.twoFactorSecret, encoding: 'base32', token: String(codigo).trim(), window: 1 });
  if (!valido) return res.status(401).json({ error: 'Código incorreto.' });
  const token = jwt.sign({ id: user.id }, JWT_SECRET, { expiresIn: '30d' });
  res.json({ token, user: safe(user) });
});

app.post('/api/auth/2fa/setup', auth, (req, res) => {
  const secret = speakeasy.generateSecret({ name: `Lota (${req.user.email})`, length: 20 });
  const user = db.users.find(u => u.id === req.user.id);
  user.twoFactorSecretPendente = secret.base32;
  saveDB(db);
  QRCode.toDataURL(secret.otpauth_url).then(qr => {
    res.json({ qrCode: qr, secretManual: secret.base32 });
  }).catch(() => res.status(500).json({ error: 'Erro ao gerar QR Code.' }));
});

app.post('/api/auth/2fa/ativar', auth, (req, res) => {
  const user = db.users.find(u => u.id === req.user.id);
  if (!user.twoFactorSecretPendente) return res.status(400).json({ error: 'Inicie a configuração antes de confirmar.' });
  const { codigo } = req.body;
  const valido = speakeasy.totp.verify({ secret: user.twoFactorSecretPendente, encoding: 'base32', token: String(codigo || '').trim(), window: 1 });
  if (!valido) return res.status(400).json({ error: 'Código incorreto. Confira o app autenticador e tente novamente.' });
  user.twoFactorSecret = user.twoFactorSecretPendente;
  user.twoFactorAtivo = true;
  delete user.twoFactorSecretPendente;
  saveDB(db);
  res.json({ ok: true, user: safe(user) });
});

app.post('/api/auth/2fa/desativar', auth, (req, res) => {
  const user = db.users.find(u => u.id === req.user.id);
  const { senha } = req.body;
  if (!senha || !bcrypt.compareSync(senha, user.senha)) return res.status(401).json({ error: 'Senha incorreta.' });
  user.twoFactorAtivo = false;
  delete user.twoFactorSecret;
  delete user.twoFactorSecretPendente;
  saveDB(db);
  res.json({ ok: true, user: safe(user) });
});

app.get('/api/auth/me', auth, (req, res) => res.json({ user: safe(req.user) }));

// ── FERRAMENTAS DE PRIVACIDADE (LGPD) ──
// Exporta todos os dados pessoais que temos sobre o usuário logado — perfil e pedidos onde ele foi
// o comprador. Atende ao direito de acesso/portabilidade previsto na LGPD.
app.get('/api/auth/meus-dados', auth, (req, res) => {
  const meusPedidos = PEDIDOS.filter(p => p.compradorUserId === req.user.id || (p.comprador?.email || '').toLowerCase() === req.user.email.toLowerCase());
  res.setHeader('Content-Disposition', 'attachment; filename="meus-dados-lota-ticketeria.json"');
  res.json({
    exportadoEm: new Date().toISOString(),
    perfil: safe(req.user),
    pedidos: meusPedidos.map(p => ({ evento: EVENTOS.find(e => e.id === p.eventoId)?.nome || p.eventoId, status: p.status, total: p.total, data: p.createdAt, ingressos: (p.tickets || []).map(t => t.codigo) }))
  });
});

// Exclui/anonimiza a conta do usuário — atende ao direito de eliminação previsto na LGPD. Não
// apaga pedidos já pagos (obrigação legal de manter registro fiscal/financeiro por um tempo), mas
// remove os dados pessoais identificáveis, mantendo só o necessário pra histórico financeiro.
app.post('/api/auth/excluir-conta', auth, async (req, res) => {
  const { senha } = req.body;
  if (!senha || !bcrypt.compareSync(senha, req.user.senha)) return res.status(401).json({ error: 'Senha incorreta.' });
  if (req.user.isAdmin) return res.status(400).json({ error: 'Não é possível excluir a conta de administrador por aqui.' });
  const anonimo = `usuario-removido-${req.user.id.slice(0, 8)}@removido.local`;
  req.user.nome = 'Usuário removido';
  req.user.email = anonimo;
  req.user.senha = bcrypt.hashSync(uuidv4(), 12);
  req.user.ativo = false;
  req.user.cpfCnpj = '';
  req.user.bio = ''; req.user.avatarUrl = ''; req.user.bannerUrl = ''; req.user.redesSociais = {};
  req.user.pagamentoInfo = { chavePix: '', tipoChavePix: '', nomeTitular: '', nomeBanco: '', numeroAgencia: '', tipoConta: '' };
  saveDB(db);
  res.json({ ok: true });
});

// Exclusão de conta específica pra PRODUTORES — com proteções extras que a exclusão genérica não
// tem, já que aqui existe evento, dinheiro de comprador e obrigações financeiras envolvidas.
app.get('/api/produtor/posso-excluir-conta', auth, organizadorOnly, (req, res) => {
  const agora = new Date().toISOString().slice(0, 10);
  const eventosFuturos = EVENTOS.filter(e => e.organizadorId === req.user.id && e.status === 'publicado' && e.dataEvento >= agora);
  const saldo = calcularSaldoProdutor(req.user.id);
  const bloqueios = [];
  if (eventosFuturos.length > 0) bloqueios.push(`Você tem ${eventosFuturos.length} evento(s) publicado(s) que ainda não aconteceu(ram). Cancele ou espere eles passarem antes de excluir a conta.`);
  if (saldo.saldoDisponivel > 0) bloqueios.push(`Você tem R$ ${saldo.saldoDisponivel.toFixed(2)} de saldo disponível ainda não recebido. Solicite o adiantamento desse valor antes de excluir a conta.`);
  res.json({ podeExcluir: bloqueios.length === 0, bloqueios, eventosFuturos: eventosFuturos.length, saldoDisponivel: saldo.saldoDisponivel });
});
app.post('/api/produtor/excluir-conta', auth, organizadorOnly, async (req, res) => {
  const { senha } = req.body;
  if (!senha || !bcrypt.compareSync(senha, req.user.senha)) return res.status(401).json({ error: 'Senha incorreta.' });
  const agora = new Date().toISOString().slice(0, 10);
  const eventosFuturos = EVENTOS.filter(e => e.organizadorId === req.user.id && e.status === 'publicado' && e.dataEvento >= agora);
  if (eventosFuturos.length > 0) return res.status(400).json({ error: 'Você ainda tem eventos publicados que não aconteceram. Cancele-os ou espere a data passar antes de excluir a conta.' });
  const saldo = calcularSaldoProdutor(req.user.id);
  if (saldo.saldoDisponivel > 0) return res.status(400).json({ error: `Você ainda tem R$ ${saldo.saldoDisponivel.toFixed(2)} de saldo disponível. Solicite o adiantamento antes de excluir a conta.` });
  // Não apagamos os eventos nem os pedidos — quem já comprou ingresso continua com acesso normal.
  // Só anonimizamos os dados pessoais do produtor, igual fazemos com contas de cliente.
  const anonimo = `produtor-removido-${req.user.id.slice(0, 8)}@removido.local`;
  req.user.nome = 'Produtor removido';
  req.user.nomePublico = 'Produtor removido';
  req.user.email = anonimo;
  req.user.senha = bcrypt.hashSync(uuidv4(), 12);
  req.user.ativo = false;
  req.user.cpfCnpj = '';
  req.user.bio = ''; req.user.avatarUrl = ''; req.user.bannerUrl = ''; req.user.redesSociais = {};
  req.user.pagamentoInfo = { chavePix: '', tipoChavePix: '', nomeTitular: '', nomeBanco: '', numeroAgencia: '', tipoConta: '' };
  req.user.twoFactorAtivo = false; req.user.twoFactorSecret = undefined;
  saveDB(db);
  registrarAuditoria(req.user, 'produtor_excluiu_propria_conta', { userId: req.user.id });
  res.json({ ok: true });
});

// ════════════════════════════════════════════════════════
// RECUPERAÇÃO DE EMERGÊNCIA DO ADMIN — não depende de e-mail.
// Só funciona se ADMIN_RECOVERY_SECRET estiver configurado no Railway,
// e só altera a conta de administrador — nunca toca em eventos, pedidos ou outros usuários.
// ════════════════════════════════════════════════════════
app.post('/api/admin/recuperar-acesso', rateLimit(300000, 5), (req, res) => {
  const secretConfigurado = process.env.ADMIN_RECOVERY_SECRET;
  if (!secretConfigurado) return res.status(503).json({ error: 'Recuperação de emergência não configurada. Defina ADMIN_RECOVERY_SECRET nas variáveis de ambiente.' });
  const secretEnviado = String(req.headers['x-recovery-secret'] || '');
  const bufA = Buffer.from(secretEnviado), bufB = Buffer.from(secretConfigurado);
  if (secretConfigurado.length < 24) return res.status(503).json({ error: 'ADMIN_RECOVERY_SECRET precisa ter pelo menos 24 caracteres.' });
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    registrarAuditoria({ id: 'sistema', nome: 'Sistema', email: '' }, 'recuperacao_acesso_chave_incorreta', { ip: ipDoCliente(req) });
    return res.status(403).json({ error: 'Chave de recuperação incorreta.' });
  }
  const admin = db.users.find(u => u.isAdmin);
  if (!admin) return res.status(404).json({ error: 'Nenhuma conta de administrador encontrada.' });
  const { novoEmail, novaSenha } = req.body;
  if (novoEmail) {
    const emailLimpo = sanitize(novoEmail, 150).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailLimpo)) return res.status(400).json({ error: 'E-mail inválido.' });
    if (db.users.find(u => u.email === emailLimpo && u.id !== admin.id)) return res.status(400).json({ error: 'Esse e-mail já está em uso por outra conta.' });
    admin.email = emailLimpo;
    admin.emailVerificado = true;
  }
  if (novaSenha) {
    if (novaSenha.length < 6) return res.status(400).json({ error: 'Nova senha muito curta (mínimo 6 caracteres).' });
    admin.senha = bcrypt.hashSync(novaSenha, 12);
  }
  admin.sessoesInvalidasAntesDe = Date.now(); // derruba sessões antigas do admin
  registrarAuditoria({ id: 'sistema', nome: 'Sistema', email: '' }, 'recuperacao_acesso_admin_usada', { ip: ipDoCliente(req), emailAdmin: admin.email, trocouEmail: !!novoEmail, trocouSenha: !!novaSenha });
  saveDB(db);
  res.json({ ok: true, email: admin.email });
});

app.get('/api/auth/indicacao', auth, (req, res) => {
  const totalIndicados = db.users.filter(u => u.indicadoPor === req.user.id).length;
  const totalIndicadosComprando = db.users.filter(u => u.indicadoPor === req.user.id && u.boasVindasCreditoConcedido).length;
  res.json({ codigoIndicacao: req.user.codigoIndicacao, saldoCredito: req.user.saldoCredito || 0, totalIndicados, totalIndicadosComprando });
});

app.post('/api/auth/confirmar-codigo', auth, rateLimit(60000, 10), (req, res) => {
  const user = db.users.find(u => u.id === req.user.id);
  if (user.emailVerificado) return res.json({ ok: true, jaVerificado: true });
  const codigo = String(req.body.codigo || '').trim();
  if (!codigo) return res.status(400).json({ error: 'Digite o código.' });
  if (!user.emailVerificacaoCodigo || !user.emailVerificacaoExpira) return res.status(400).json({ error: 'Nenhum código pendente. Peça um novo.' });
  if (new Date(user.emailVerificacaoExpira) < new Date()) return res.status(400).json({ error: 'Esse código expirou. Peça um novo.' });
  // Limite de tentativas POR CÓDIGO — com só o limite por IP, dava pra tentar os 1 milhão de combinações
  // trocando de IP. Depois de 5 erros o código é cancelado e é preciso pedir outro.
  const tentativas = user.emailVerificacaoTentativas || 0;
  if (tentativas >= MAX_TENTATIVAS_CODIGO) {
    user.emailVerificacaoCodigo = null; user.emailVerificacaoExpira = null; saveDB(db);
    return res.status(400).json({ error: 'Muitas tentativas incorretas. Peça um novo código.' });
  }
  const esperado = Buffer.from(user.emailVerificacaoCodigo);
  const recebido = Buffer.from(codigo);
  const igual = esperado.length === recebido.length && crypto.timingSafeEqual(esperado, recebido);
  if (!igual) {
    user.emailVerificacaoTentativas = tentativas + 1;
    const restantes = MAX_TENTATIVAS_CODIGO - user.emailVerificacaoTentativas;
    if (restantes <= 0) { user.emailVerificacaoCodigo = null; user.emailVerificacaoExpira = null; }
    saveDB(db);
    return res.status(400).json({ error: restantes > 0 ? `Código incorreto. Você tem mais ${restantes} tentativa${restantes > 1 ? 's' : ''}.` : 'Código incorreto. Por segurança, esse código foi cancelado — peça um novo.' });
  }
  user.emailVerificado = true;
  user.emailVerificacaoCodigo = null; user.emailVerificacaoExpira = null; user.emailVerificacaoTentativas = 0;
  saveDB(db);
  res.json({ ok: true });
});

app.post('/api/auth/reenviar-verificacao', auth, rateLimit(60000, 10), async (req, res) => {
  if (req.user.emailVerificado) return res.json({ ok: true, jaVerificado: true });
  // Trava POR CONTA (o limite por IP sozinho não segura quem usa vários aparelhos, e pune quem divide o
  // mesmo IP — comum em rede de celular): no mínimo 20s entre um envio e outro pra mesma pessoa.
  const falta = segundosAteReenvio(req.user);
  if (falta > 0) return res.status(429).json({ error: `Aguarde ${falta} segundos antes de pedir outro código.`, aguardarSegundos: falta });
  const ok = await enviarCodigoVerificacao(req.user).catch(() => false);
  // Antes respondia "ok" mesmo quando o e-mail NÃO saía — a tela dizia "Novo código enviado!" à toa.
  if (!ok) return res.status(502).json({ error: MSG_FALHA_ENVIO_EMAIL, falhaEnvio: true, aguardarSegundos: segundosAteReenvio(req.user) });
  res.json({ ok: true, aguardarSegundos: segundosAteReenvio(req.user) });
});

// Chamada pela tela de código quando ela abre: garante que existe um código válido a caminho. Cobre quem
// volta depois (login) — antes a tela dizia "enviamos um código" mas nada era enviado, e o código do
// cadastro (15 min) já tinha expirado. Não envia nada se já existe código válido e o último envio deu certo.
app.post('/api/auth/garantir-codigo', auth, rateLimit(60000, 6), async (req, res) => {
  if (req.user.emailVerificado) return res.json({ ok: true, jaVerificado: true });
  if (codigoVerificacaoAtivo(req.user) && req.user.emailVerificacaoEnvioStatus !== 'falhou') return res.json({ ok: true, enviado: false, aguardarSegundos: segundosAteReenvio(req.user) });
  const ok = await enviarCodigoVerificacao(req.user).catch(() => false);
  if (!ok) return res.status(502).json({ error: MSG_FALHA_ENVIO_EMAIL, falhaEnvio: true, aguardarSegundos: segundosAteReenvio(req.user) });
  res.json({ ok: true, enviado: true, aguardarSegundos: segundosAteReenvio(req.user) });
});

// Troca o e-mail de uma conta que AINDA NÃO confirmou o endereço (digitou errado no cadastro). Antes não
// havia saída: "reenviar" mandava sempre pro mesmo endereço errado, e a pessoa ficava presa na conta.
app.post('/api/auth/corrigir-email', auth, rateLimit(60000, 5), async (req, res) => {
  const user = req.user;
  if (user.emailVerificado) return res.status(400).json({ error: 'Seu e-mail já foi confirmado. Pra trocar, use as configurações do perfil.' });
  const novoEmail = sanitize(req.body.novoEmail || '', 150).toLowerCase();
  if (!novoEmail) return res.status(400).json({ error: 'Digite o e-mail correto.' });
  if (novoEmail === user.email) return res.status(400).json({ error: 'Esse já é o e-mail da sua conta. Se o código não chegou, use "reenviar código".' });
  if (db.users.some(u => u.id !== user.id && u.email === novoEmail)) return res.status(400).json({ error: 'E-mail já cadastrado.' });
  const validacao = await validarEmailParaCadastro(novoEmail);
  if (!validacao.ok) return res.status(400).json({ error: validacao.mensagem, sugestao: validacao.sugestao });
  user.email = novoEmail;
  user.emailVerificacaoCodigo = null; user.emailVerificacaoExpira = null; user.emailVerificacaoTentativas = 0;
  saveDB(db);
  const ok = await enviarCodigoVerificacao(user, { forcarNovo: true }).catch(() => false);
  res.json({ ok: true, email: novoEmail, emailEnviado: ok, aguardarSegundos: segundosAteReenvio(user) });
});

app.patch('/api/auth/perfil', auth, (req, res) => {
  const user = db.users.find(u => u.id === req.user.id);
  const { nome, bio, avatarUrl, bannerUrl, redesSociais, senhaAtual, novaSenha, novoEmail, cpfCnpj, tipoDocumento, pagamentoInfo } = req.body;
  if (nome) user.nome = sanitize(nome, 100);
  if (bio !== undefined) user.bio = sanitize(bio, 500);
  if (avatarUrl !== undefined) user.avatarUrl = sanitizeImagem(avatarUrl);
  if (bannerUrl !== undefined) user.bannerUrl = sanitizeImagem(bannerUrl);
  if (redesSociais) user.redesSociais = { instagram: sanitize(redesSociais.instagram||'',60), tiktok: sanitize(redesSociais.tiktok||'',60), site: sanitize(redesSociais.site||'',200) };
  if (cpfCnpj !== undefined) user.cpfCnpj = sanitize(cpfCnpj, 20).replace(/[^\d]/g, '');
  if (tipoDocumento !== undefined) user.tipoDocumento = tipoDocumento === 'cnpj' ? 'cnpj' : 'cpf';
  if (pagamentoInfo) {
    const pixAnterior = user.pagamentoInfo?.chavePix || '';
    if (sanitize(pagamentoInfo.chavePix || '', 140) !== pixAnterior) {
      registrarAuditoria(user, 'alterou_chave_pix', { de: pixAnterior, para: sanitize(pagamentoInfo.chavePix || '', 140), ip: ipDoCliente(req) });
    }
    user.pagamentoInfo = {
      chavePix: sanitize(pagamentoInfo.chavePix || '', 140),
      tipoChavePix: sanitize(pagamentoInfo.tipoChavePix || '', 20),
      nomeTitular: sanitize(pagamentoInfo.nomeTitular || '', 100),
      nomeBanco: sanitize(pagamentoInfo.nomeBanco || '', 80),
      numeroAgencia: sanitize(pagamentoInfo.numeroAgencia || '', 20),
      tipoConta: sanitize(pagamentoInfo.tipoConta || '', 20)
    };
  }
  // Trocar e-mail ou senha exige confirmar a senha atual — proteção contra alguém mexer na conta sem autorização
  if (novoEmail) {
    if (!senhaAtual || !bcrypt.compareSync(senhaAtual, user.senha)) return res.status(401).json({ error: 'Senha atual incorreta.' });
    const emailNormalizado = sanitize(novoEmail, 150).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailNormalizado)) return res.status(400).json({ error: 'E-mail inválido.' });
    if (emailNormalizado !== user.email && db.users.find(u => u.email === emailNormalizado)) return res.status(400).json({ error: 'Esse e-mail já está em uso por outra conta.' });
    if (emailNormalizado !== user.email) registrarAuditoria(user, 'alterou_email', { de: user.email, para: emailNormalizado, ip: ipDoCliente(req) });
    user.email = emailNormalizado;
    user.emailVerificado = false;
  }
  if (novaSenha) {
    if (!senhaAtual || !bcrypt.compareSync(senhaAtual, user.senha)) return res.status(401).json({ error: 'Senha atual incorreta.' });
    if (novaSenha.length < 6) return res.status(400).json({ error: 'Nova senha muito curta.' });
    user.senha = bcrypt.hashSync(novaSenha, 12);
  }
  saveDB(db);
  res.json({ user: safe(user) });
});

app.post('/api/auth/tornar-organizador', auth, (req, res) => {
  const user = db.users.find(u => u.id === req.user.id);
  if (user.isOrganizador) return res.json({ user: safe(user) });
  const { nomePublico, bio, aceitouTermos } = req.body;
  if (!nomePublico) return res.status(400).json({ error: 'Nome público obrigatório.' });
  // Aceite explícito e obrigatório dos Termos de Responsabilidade do Produtor — sem isso, ninguém
  // vira produtor. Guardamos a data/hora exata como prova de que o aceite aconteceu.
  if (!aceitouTermos) return res.status(400).json({ error: 'É necessário aceitar os Termos de Responsabilidade do Produtor.' });
  const slugsExistentes = db.users.filter(u => u.organizadorSlug).map(u => u.organizadorSlug);
  user.isOrganizador = true;
  user.nomePublico = sanitize(nomePublico, 100);
  user.organizadorSlug = gerarSlugUnico(nomePublico, slugsExistentes);
  user.bio = sanitize(bio || '', 500);
  user.aceitouTermosProdutorEm = new Date().toISOString();
  user.podeAntecipar = false; // só quem tem contrato com a gente pode solicitar adiantamento — ver rota de admin
  saveDB(db);
  res.json({ user: safe(user) });
});

// ════════════════════════════════════════════════════════
// EQUIPE — colaboradores com acesso somente de visualização
// ════════════════════════════════════════════════════════
// Procura conta pelo e-mail ignorando maiúscula/minúscula e espaços — contas criadas por caminhos
// diferentes (cadastro normal, login do Google) nem sempre guardam o e-mail do mesmo jeito, e a busca
// exata fazia aparecer "não existe conta com esse e-mail" pra uma conta que existia.
function acharUsuarioPorEmail(email) {
  const alvo = String(email || '').trim().toLowerCase();
  if (!alvo) return undefined;
  return db.users.find(u => String(u.email || '').trim().toLowerCase() === alvo);
}
app.get('/api/produtor/colaboradores', auth, organizadorOnly, (req, res) => {
  const membros = db.users.filter(u => u.colaboradorDe === req.user.id).map(u => ({ id: u.id, nome: u.nome, email: u.email }));
  res.json({ colaboradores: membros });
});

app.post('/api/produtor/colaboradores', auth, organizadorOnly, (req, res) => {
  const email = sanitize(req.body.email || '', 150).toLowerCase();
  if (!email) return res.status(400).json({ error: 'Informe o e-mail da pessoa.' });
  const pessoa = acharUsuarioPorEmail(email);
  if (!pessoa) return res.status(404).json({ error: 'Não existe conta cadastrada com esse e-mail. Peça para a pessoa criar uma conta primeiro.' });
  if (pessoa.id === req.user.id) return res.status(400).json({ error: 'Você não pode se adicionar como colaborador de si mesmo.' });
  if (pessoa.isOrganizador) return res.status(400).json({ error: 'Essa conta já é de um produtor e não pode ser adicionada como colaboradora.' });
  if (pessoa.colaboradorDe && pessoa.colaboradorDe !== req.user.id) return res.status(400).json({ error: 'Essa pessoa já é colaboradora de outro produtor.' });
  pessoa.colaboradorDe = req.user.id;
  saveDB(db);
  res.status(201).json({ ok: true, colaborador: { id: pessoa.id, nome: pessoa.nome, email: pessoa.email } });
});

app.delete('/api/produtor/colaboradores/:userId', auth, organizadorOnly, (req, res) => {
  const pessoa = db.users.find(u => u.id === req.params.userId && u.colaboradorDe === req.user.id);
  if (!pessoa) return res.status(404).json({ error: 'Colaborador não encontrado.' });
  pessoa.colaboradorDe = null;
  saveDB(db);
  res.json({ ok: true });
});

// ── Colaboradores POR EVENTO — cada pessoa só acompanha as vendas do evento em que foi
// adicionada, não de todos os eventos do produtor de uma vez.
app.get('/api/eventos/:id/colaboradores', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const membros = (ev.colaboradoresIds || []).map(id => db.users.find(u => u.id === id)).filter(Boolean).map(u => ({ id: u.id, nome: u.nome, email: u.email }));
  res.json({ colaboradores: membros });
});
app.post('/api/eventos/:id/colaboradores', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const email = sanitize(req.body.email || '', 150).toLowerCase();
  if (!email) return res.status(400).json({ error: 'Informe o e-mail da pessoa.' });
  const pessoa = acharUsuarioPorEmail(email);
  if (!pessoa) return res.status(404).json({ error: 'Não existe conta cadastrada com esse e-mail. Peça para a pessoa criar uma conta primeiro.' });
  if (pessoa.id === req.user.id) return res.status(400).json({ error: 'Você não pode se adicionar como colaborador de si mesmo.' });
  if (pessoa.isOrganizador) return res.status(400).json({ error: 'Essa conta já é de um produtor e não pode ser adicionada como colaboradora.' });
  if (!ev.colaboradoresIds) ev.colaboradoresIds = [];
  if (ev.colaboradoresIds.includes(pessoa.id)) return res.status(400).json({ error: 'Essa pessoa já é colaboradora deste evento.' });
  ev.colaboradoresIds.push(pessoa.id);
  persistEventos();
  res.status(201).json({ ok: true, colaborador: { id: pessoa.id, nome: pessoa.nome, email: pessoa.email } });
});
app.delete('/api/eventos/:id/colaboradores/:userId', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  if (!ev.colaboradoresIds || !ev.colaboradoresIds.includes(req.params.userId)) return res.status(404).json({ error: 'Colaborador não encontrado neste evento.' });
  ev.colaboradoresIds = ev.colaboradoresIds.filter(id => id !== req.params.userId);
  persistEventos();
  res.json({ ok: true });
});

// ── Acesso SOMENTE SCANNER — pra quem vai só escanear ingresso na porta, sem ver nada do resto
// do evento (vendas, financeiro, lotes, etc). Essa pessoa usa uma tela própria e separada
// (scanner.html), nunca o painel completo.
app.get('/api/eventos/:id/colaboradores-scanner', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const membros = (ev.colaboradoresScannerIds || []).map(id => db.users.find(u => u.id === id)).filter(Boolean).map(u => ({ id: u.id, nome: u.nome, email: u.email }));
  res.json({ colaboradores: membros });
});
app.post('/api/eventos/:id/colaboradores-scanner', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const email = sanitize(req.body.email || '', 150).toLowerCase();
  if (!email) return res.status(400).json({ error: 'Informe o e-mail da pessoa.' });
  const pessoa = acharUsuarioPorEmail(email);
  if (!pessoa) return res.status(404).json({ error: 'Não existe conta cadastrada com esse e-mail. Peça para a pessoa criar uma conta primeiro.' });
  if (pessoa.id === req.user.id) return res.status(400).json({ error: 'Você não pode se adicionar como colaborador de si mesmo.' });
  if (pessoa.isOrganizador) return res.status(400).json({ error: 'Essa conta já é de um produtor e não pode ser adicionada como colaboradora.' });
  if (!ev.colaboradoresScannerIds) ev.colaboradoresScannerIds = [];
  if (ev.colaboradoresScannerIds.includes(pessoa.id)) return res.status(400).json({ error: 'Essa pessoa já tem acesso ao scanner deste evento.' });
  ev.colaboradoresScannerIds.push(pessoa.id);
  persistEventos();
  res.status(201).json({ ok: true, colaborador: { id: pessoa.id, nome: pessoa.nome, email: pessoa.email } });
});
app.delete('/api/eventos/:id/colaboradores-scanner/:userId', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  if (!ev.colaboradoresScannerIds || !ev.colaboradoresScannerIds.includes(req.params.userId)) return res.status(404).json({ error: 'Colaborador não encontrado neste evento.' });
  ev.colaboradoresScannerIds = ev.colaboradoresScannerIds.filter(id => id !== req.params.userId);
  persistEventos();
  res.json({ ok: true });
});
// Lista mínima de eventos que essa pessoa pode escanear — usada pela tela dedicada, pra ela ir
// direto pro evento certo (ou escolher, se tiver acesso a mais de um) sem nunca tocar no painel completo.
app.get('/api/meus-eventos-scanner', auth, (req, res) => {
  const eventos = EVENTOS.filter(e => (e.colaboradoresScannerIds || []).includes(req.user.id))
    .map(e => ({ id: e.id, nome: e.nome, dataEvento: e.dataEvento, imagemCapa: e.imagemCapa }));
  res.json({ eventos });
});
// Dados mínimos pra tela de check-in — só o necessário pra escanear e ver o contador de entradas,
// nada de vendas, financeiro ou qualquer outra informação sensível do evento.
app.get('/api/eventos/:id/checkin-info', auth, (req, res) => {
  const ev = eventoAcessivelParaCheckin(req.params.id, req.user);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado ou sem acesso.' });
  const pedidosPagos = PEDIDOS.filter(p => p.eventoId === ev.id && p.status === 'pago');
  const totalIngressos = pedidosPagos.reduce((s, p) => s + (p.tickets || []).length, 0);
  const totalUsados = pedidosPagos.reduce((s, p) => s + (p.tickets || []).filter(t => t.usado).length, 0);
  res.json({ id: ev.id, nome: ev.nome, dataEvento: ev.dataEvento, imagemCapa: ev.imagemCapa, totalIngressos, totalUsados });
});


// (MP_CLIENT_ID/MP_CLIENT_SECRET não são mais necessários — pagamento único via MP_ACCESS_TOKEN)
const MP_API = 'https://api.mercadopago.com';
const ASAAS_API_KEY = process.env.ASAAS_API_KEY || '';
const ASAAS_SANDBOX = process.env.ASAAS_SANDBOX === 'true';
const ASAAS_API = ASAAS_SANDBOX ? 'https://api-sandbox.asaas.com/v3' : 'https://api.asaas.com/v3';
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const RESEND_FROM    = process.env.RESEND_FROM_EMAIL || 'Lota <onboarding@resend.dev>';
const RESEND_API_URL = process.env.RESEND_API_URL || 'https://api.resend.com/emails';
// Se RESEND_FROM_EMAIL não estiver configurada, o código cai no remetente de TESTE do Resend — que só
// entrega no e-mail do dono da conta Resend. Resultado: nenhum cliente recebe nada, e não aparece erro
// em lugar nenhum. Por isso o aviso no início, e o status também aparece no /health e no painel admin.
const REMETENTE_DE_TESTE = /@resend\.dev>?\s*$/i.test(RESEND_FROM);
if (RESEND_API_KEY && REMETENTE_DE_TESTE) console.error('⚠️⚠️⚠️ ATENÇÃO: RESEND_FROM_EMAIL não está configurada (usando resend.dev). Nesse modo o Resend SÓ entrega no e-mail do dono da conta — NENHUM cliente vai receber e-mails (código de cadastro, ingressos, etc).');

// Registro em memória dos envios recentes — pro admin enxergar POR QUE um e-mail não saiu (cota do plano
// estourada, domínio não verificado, etc). Antes qualquer falha só aparecia como uma linha solta no log.
const ESTADO_EMAIL = { enviadosOk: 0, falhas: 0, ultimaFalha: null, ultimoSucesso: null, historico: [] };
function mascararEmail(e) { const [u, d] = String(e || '').split('@'); return d ? `${(u || '')[0] || ''}***@${d}` : '(inválido)'; }
function registrarResultadoEmail(rotulo, destinatario, r) {
  const item = { em: new Date().toISOString(), ok: !!r.ok, rotulo: String(rotulo || '').slice(0, 60), para: mascararEmail(destinatario), status: r.status || 0, tipo: r.tipo || '', mensagem: String(r.mensagem || '').slice(0, 200), tentativas: r.tentativas || 1 };
  if (r.ok) { ESTADO_EMAIL.enviadosOk++; ESTADO_EMAIL.ultimoSucesso = item; } else { ESTADO_EMAIL.falhas++; ESTADO_EMAIL.ultimaFalha = item; }
  ESTADO_EMAIL.historico.push(item);
  if (ESTADO_EMAIL.historico.length > 50) ESTADO_EMAIL.historico.shift();
}
// Chama o Resend com repetição automática SÓ pra falhas passageiras (limite de 5 req/s → 429, ou erro 5xx
// / rede). Cota diária/mensal estourada e erros de configuração NÃO adiantam repetir. A chave de
// idempotência garante que, se uma tentativa chegou mas a resposta se perdeu, repetir NÃO manda o e-mail duplicado.
async function chamarResend(payload, rotulo) {
  const chaveIdempotencia = uuidv4();
  const esperas = [0, 700, 2000];
  let ultimo = { ok: false, status: 0, tipo: 'rede', mensagem: '' };
  let tentativas = 0;
  for (const espera of esperas) {
    if (espera) await new Promise(r => setTimeout(r, espera));
    tentativas++;
    try {
      const r = await fetch(RESEND_API_URL, {
        method: 'POST', timeout: 15000,
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Idempotency-Key': chaveIdempotencia },
        body: JSON.stringify(payload)
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok) { const res = { ok: true, status: r.status, data, tentativas }; registrarResultadoEmail(rotulo, payload.to, res); return res; }
      const tipo = data.name || data.type || '';
      const mensagem = data.message || '';
      ultimo = { ok: false, status: r.status, tipo, mensagem };
      const ehCota = /quota/i.test(tipo) || /quota/i.test(mensagem);
      const passageiro = (r.status === 429 && !ehCota) || r.status >= 500;
      if (!passageiro) break;
    } catch (e) { ultimo = { ok: false, status: 0, tipo: 'rede', mensagem: e.message }; }
  }
  const res = { ...ultimo, tentativas };
  registrarResultadoEmail(rotulo, payload.to, res);
  return res;
}
function htmlParaTexto(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, '$2 ($1)')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|h[1-6]|tr|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
async function enviarEmailGenerico(destinatario, assunto, html, extra = {}) {
  if (!RESEND_API_KEY || !destinatario) { console.error('Resend não configurado ou destinatário ausente ao tentar enviar:', assunto); return false; }
  // Sempre manda também a versão em TEXTO (e-mail só em HTML pontua pior nos filtros de spam) e um
  // endereço de resposta, quando configurado.
  const payload = { from: RESEND_FROM, to: destinatario, subject: assunto, html, text: extra.text || htmlParaTexto(html) };
  if (SUPORTE_EMAIL) payload.reply_to = SUPORTE_EMAIL;
  const r = await chamarResend(payload, assunto);
  if (!r.ok) { console.error('Resend recusou o e-mail:', assunto, '| destinatário:', destinatario, '| status:', r.status, '| tipo:', r.tipo, '| mensagem:', r.mensagem, '| tentativas:', r.tentativas); }
  else { console.log('Resend aceitou o e-mail com sucesso:', assunto, '| destinatário:', destinatario, '| id:', r.data.id, r.tentativas > 1 ? `| (precisou de ${r.tentativas} tentativas)` : ''); }
  return r.ok;
}

async function notificarSeguidoresNovoEvento(ev, organizador, baseUrl) {
  const seguidores = FOLLOWS.filter(f => f.organizadorId === organizador.id);
  if (!seguidores.length) return;
  const nomeExibicao = organizador.nomePublico || organizador.nome;
  const linkEvento = `${baseUrl}/e/${ev.slug}`;
  const dataStr = ev.dataEvento ? parseDataLocal(ev.dataEvento).toLocaleDateString('pt-BR', { day: '2-digit', month: 'long', year: 'numeric' }) : '';
  console.log(`Notificando ${seguidores.length} seguidor(es) de ${nomeExibicao} sobre o novo evento "${ev.nome}"`);
  for (const f of seguidores) {
    const seguidor = db.users.find(u => u.id === f.userId);
    if (!seguidor?.email) continue;
    const html = `<div style="background:#0F0E0C;padding:32px 20px;font-family:Arial,sans-serif;color:#F0EDE8;"><div style="max-width:480px;margin:0 auto;">
      <div style="margin-bottom:20px;"><img src="${baseUrl}/logo-header.png" alt="Lota" height="28" style="vertical-align:middle;margin-right:8px"><span style="font-size:20px;font-weight:800;color:#C47B14;vertical-align:middle;">Lota</span></div>
      <p style="font-size:13px;color:#A09880;margin-bottom:6px;">${esc(nomeExibicao)} acabou de publicar um novo evento</p>
      <h2 style="font-size:20px;font-weight:800;color:#fff;margin-bottom:10px;">${esc(ev.nome)}</h2>
      ${dataStr ? `<p style="font-size:13px;color:#A09880;margin-bottom:20px;">📅 ${dataStr}${ev.cidade ? ' · ' + esc(ev.cidade) : ''}</p>` : ''}
      <a href="${linkEvento}" style="display:inline-block;background:#E8961A;color:#18160F;font-weight:800;padding:12px 24px;border-radius:9px;text-decoration:none;font-size:14px;">Ver evento e comprar →</a>
      <p style="font-size:11px;color:#605848;margin-top:24px;">Você está recebendo esse e-mail porque segue ${esc(nomeExibicao)} na Lota.</p>
      </div></div>`;
    await enviarEmailGenerico(seguidor.email, `${nomeExibicao} publicou: ${ev.nome}`, html);
  }
}

// ════════════════════════════════════════════════════════
// RECUPERAÇÃO DE SENHA
// ════════════════════════════════════════════════════════
app.post('/api/auth/esqueci-senha', rateLimit(60000, 5), async (req, res) => {
  const email = sanitize(req.body.email || '', 150).toLowerCase();
  // Sempre responde sucesso, mesmo se o e-mail não existir — evita expor quais e-mails estão cadastrados
  const user = db.users.find(u => u.email === email);
  console.log(`Recuperação de senha solicitada para "${email}" — conta encontrada: ${user ? 'sim' : 'NÃO'}`);
  if (user) {
    // `ph` amarra o link à senha ATUAL: depois que a senha é trocada, o mesmo link não funciona mais (uso único).
    const token = jwt.sign({ uid: user.id, tipo: 'reset', ph: crypto.createHash('sha256').update(String(user.senha || '')).digest('hex').slice(0, 16) }, JWT_SECRET, { expiresIn: '30m' });
    const host = req.get('host'); const proto = req.get('x-forwarded-proto') || 'https';
    // `retorno`: página pra onde a pessoa volta depois de trocar a senha (ex.: o evento que ela estava comprando).
    // Só aceita caminho interno simples — nunca uma URL externa (evita redirecionamento malicioso).
    const retornoBruto = String(req.body.retorno || '');
    const retorno = /^\/[A-Za-z0-9\-_\/.]{0,120}$/.test(retornoBruto) && !retornoBruto.includes('//') ? retornoBruto : '';
    const link = `${proto}://${host}/redefinir-senha.html?token=${token}${retorno ? '&retorno=' + encodeURIComponent(retorno) : ''}`;
    const html = `<div style="background:#0F0E0C;padding:32px 20px;font-family:Arial,sans-serif;color:#F0EDE8;"><div style="max-width:480px;margin:0 auto;">
      <div style="margin-bottom:20px;"><img src="${proto}://${host}/logo-header.png" alt="Lota" height="28" style="vertical-align:middle;margin-right:8px"><span style="font-size:20px;font-weight:800;color:#C47B14;vertical-align:middle;">Lota</span></div>
      <h2 style="font-size:18px;margin-bottom:12px;">Redefinir sua senha</h2>
      <p style="font-size:13px;color:#A09880;margin-bottom:20px;">Clique no botão abaixo para criar uma nova senha. Este link expira em 30 minutos.</p>
      <a href="${link}" style="display:inline-block;background:#E8961A;color:#18160F;font-weight:800;padding:12px 24px;border-radius:9px;text-decoration:none;font-size:14px;">Redefinir senha →</a>
      <p style="font-size:11px;color:#605848;margin-top:24px;">Se você não pediu isso, pode ignorar este e-mail com segurança.</p>
      </div></div>`;
    await enviarEmailGenerico(user.email, '🔑 Redefinir sua senha — Lota', html);
  }
  res.json({ ok: true, message: 'Se o e-mail existir, você receberá um link de redefinição.' });
});

app.post('/api/auth/redefinir-senha', rateLimit(60000, 10), (req, res) => {
  const { token, novaSenha } = req.body;
  if (!token || !novaSenha) return res.status(400).json({ error: 'Dados incompletos.' });
  if (novaSenha.length < 6) return res.status(400).json({ error: 'Senha deve ter pelo menos 6 caracteres.' });
  let dec;
  try { dec = jwt.verify(token, JWT_SECRET); } catch(e) { return res.status(400).json({ error: 'Link inválido ou expirado. Solicite um novo.' }); }
  if (dec.tipo !== 'reset') return res.status(400).json({ error: 'Link inválido.' });
  const user = db.users.find(u => u.id === dec.uid);
  if (!user) return res.status(400).json({ error: 'Usuário não encontrado.' });
  if (dec.ph && dec.ph !== crypto.createHash('sha256').update(String(user.senha || '')).digest('hex').slice(0, 16)) {
    return res.status(400).json({ error: 'Este link já foi usado. Solicite um novo em "Esqueci minha senha".' });
  }
  user.senha = bcrypt.hashSync(novaSenha, 12);
  // Quem abriu o link recebeu o e-mail → o endereço está provado. Evita cliente preso sem conseguir confirmar o cadastro.
  if (!user.emailVerificado) {
    user.emailVerificado = true;
    delete user.emailVerificacaoCodigo; delete user.emailVerificacaoExpira; delete user.emailVerificacaoTentativas;
  }
  user.sessoesInvalidasAntesDe = Date.now(); // derruba logins antigos dessa conta
  registrarAuditoria(user, 'redefiniu_senha', { ip: ipDoCliente(req) });
  saveDB(db);
  res.json({ ok: true });
});

// ════════════════════════════════════════════════════════
// MEUS INGRESSOS (comprador logado)
// ════════════════════════════════════════════════════════
app.get('/api/meus-ingressos', auth, (req, res) => {
  const emailUsuario = req.user.email.toLowerCase();
  const meusPedidos = PEDIDOS.filter(p => p.status === 'pago' && (p.compradorUserId === req.user.id || (p.comprador?.email || '').toLowerCase() === emailUsuario));
  const idsPedidosProprios = new Set(meusPedidos.map(p => p.id));
  // Bug corrigido: antes, um ingresso TRANSFERIDO pra essa pessoa nunca aparecia aqui — a busca só
  // olhava quem comprou o pedido originalmente, nunca o titular atual de cada ingresso individual.
  // Isso significava que quem recebia um ingresso só conseguia acessá-lo pelo e-mail (se chegasse),
  // nunca fazendo login. Agora também incluímos pedidos de outras pessoas em que algum ingresso
  // específico foi transferido pra esse e-mail — mas só mostramos ESSE ingresso, não os outros do
  // mesmo pedido que continuam sendo de outra pessoa.
  const pedidosComTransferencia = PEDIDOS.filter(p => p.status === 'pago' && !idsPedidosProprios.has(p.id) && (p.tickets || []).some(t => (t.titularEmail || '').toLowerCase() === emailUsuario));

  function montarEntrada(p, ticketsFiltrados, recebidoPorTransferencia) {
    const ev = EVENTOS.find(e => e.id === p.eventoId);
    const tickets = ticketsFiltrados.map(t => {
      if (ev?.barConfig?.ativo) {
        const conta = calcularContaBar(ev.id, t.codigo);
        return { ...t, barAtivo: true, saldoCashless: conta.saldoCashless, contaAbertaPosPago: conta.contaAbertaPosPago };
      }
      return t;
    });
    return { pedidoId: p.id, eventoId: p.eventoId, eventoNome: ev?.nome || 'Evento', eventoSlug: ev?.slug || '', dataEvento: ev?.dataEvento || null, imagemCapa: ev?.imagemCapa || '', total: p.total, tickets, createdAt: p.createdAt, recebidoPorTransferencia: !!recebidoPorTransferencia };
  }

  const comEvento = meusPedidos.map(p => montarEntrada(p, p.tickets || []));
  const transferidos = pedidosComTransferencia.map(p => montarEntrada(p, (p.tickets || []).filter(t => (t.titularEmail || '').toLowerCase() === emailUsuario), true));
  const todos = [...comEvento, ...transferidos].sort((a,b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json({ pedidos: todos });
});

// Pagamentos agora são recebidos numa ÚNICA conta da plataforma (não mais OAuth por produtor).
// O valor devido a cada produtor é calculado internamente e pago por PIX manual via pedido de adiantamento.
// Tira espaços, quebras de linha e aspas coladas junto do valor no Railway (token em branco/com lixo = 401 "authorization value not present")
const MP_PLATFORM_TOKEN = (process.env.MP_ACCESS_TOKEN || '').trim().replace(/^["']+|["']+$/g, '').trim();
const MP_PUBLIC_KEY = process.env.MP_PUBLIC_KEY || '';
function isTestToken(token) { return /^TEST-/i.test(token || ''); }

// ════════════════════════════════════════════════════════
// EVENTOS (organizador)
// ════════════════════════════════════════════════════════
app.get('/api/meus-eventos', auth, organizadorOuColaborador, (req, res) => {
  let eventos;
  if (req.user.isOrganizador) {
    // Produtor vê os PRÓPRIOS eventos e também os de outros produtores em cujas equipes foi
    // adicionado. Antes só aparecia o que era dele — quem era produtor E membro de equipe nunca via
    // o evento da equipe na lista, mesmo com o acesso concedido corretamente.
    eventos = EVENTOS.filter(e => e.organizadorId === req.user.id || (e.colaboradoresIds || []).includes(req.user.id));
  } else {
    // Colaborador puro: vê só os eventos em que foi adicionado especificamente, mais os eventos do
    // produtor a quem ainda está vinculado pelo jeito antigo (compatibilidade com quem já usava isso).
    eventos = EVENTOS.filter(e => (e.colaboradoresIds || []).includes(req.user.id) || (req.user.colaboradorDe && e.organizadorId === req.user.colaboradorDe));
  }
  const comStatusExibicao = eventos.map(e => ({ ...e, statusExibicao: statusExibicaoEvento(e) }));
  res.json({ eventos: comStatusExibicao, modoVisualizacao: !req.user.isOrganizador });
});

app.post('/api/eventos', auth, organizadorOnly, (req, res) => {
  const { nome, descricao, dataEvento, horaEvento, local, cidade, categoria, imagemCapa, videoUrl, capacidadeMaxima } = req.body;
  if (!nome || !dataEvento) return res.status(400).json({ error: 'Nome e data obrigatórios.' });
  const slugsExistentes = Object.keys(db.ticketSlugs);
  const slug = gerarSlugUnico(nome, slugsExistentes);
  const evento = {
    id: uuidv4(), organizadorId: req.user.id, slug,
    nome: sanitize(nome, 100), descricao: sanitize(descricao || '', 2000),
    dataEvento, horaEvento: sanitize(horaEvento || '', 10),
    local: sanitize(local || '', 150), cidade: sanitize(cidade || '', 80),
    categoria: sanitize(categoria || 'Festas e shows', 40),
    imagemCapa: sanitizeImagem(imagemCapa || ''),
    videoUrl: extrairYoutubeId(videoUrl || '') ? sanitize(videoUrl, 200) : '',
    status: 'rascunho',
    cores: { primaria: '#C47B14', fundo: '#18160F' },
    // Limite total de ingressos do evento (soma de todos os lotes) — 0 ou vazio significa sem limite.
    capacidadeMaxima: Math.max(0, parseInt(capacidadeMaxima) || 0),
    destaque: false,
    lotes: [], cupons: [], promoters: [],
    pixels: { metaPixelId: '', tiktokPixelId: '', gaMeasurementId: '', googleAdsConversionId: '', googleAdsConversionLabel: '' },
    politicaCancelamento: 'sem-cancelamento',
    mapaAssentos: { ativo: false, palco: 'PALCO', setores: [] },
    assentosOcupados: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
  };
  EVENTOS.push(evento);
  db.ticketSlugs[slug] = { userId: req.user.id, eventoId: evento.id };
  saveDB(db); persistEventos();
  res.status(201).json({ evento });
});

app.get('/api/eventos/:id', auth, (req, res) => {
  const ev = eventoVisivelPara(req.params.id, req.user);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  res.json({ evento: ev, somenteLeitura: ev.organizadorId !== req.user.id });
});

app.patch('/api/eventos/:id', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const campos = ['nome','descricao','dataEvento','horaEvento','local','cidade','categoria','politicaCancelamento'];
  campos.forEach(c => { if (req.body[c] !== undefined) ev[c] = typeof req.body[c] === 'string' ? sanitize(req.body[c], c === 'descricao' ? 2000 : 150) : req.body[c]; });
  if (req.body.capacidadeMaxima !== undefined) {
    const novoLimite = Math.max(0, parseInt(req.body.capacidadeMaxima) || 0);
    const totalAtual = (ev.lotes || []).reduce((s, l) => s + l.qtdTotal, 0);
    if (novoLimite > 0 && totalAtual > novoLimite) {
      return res.status(400).json({ error: `Já existem ${totalAtual} ingressos configurados nos lotes — reduza os lotes antes de diminuir o limite pra ${novoLimite}.` });
    }
    ev.capacidadeMaxima = novoLimite;
  }
  if (req.body.imagemCapa !== undefined) ev.imagemCapa = sanitizeImagem(req.body.imagemCapa);
  if (req.body.bannerLargo !== undefined) ev.bannerLargo = sanitizeImagem(req.body.bannerLargo);
  // Mapa do local em PDF (imagem do teatro/casa de show com os setores) — é só uma referência
  // visual pro comprador ver onde fica cada área; o preço de cada setor continua sendo definido
  // normalmente pelos Lotes (um lote pra cada setor mostrado no mapa, mais um lote "Geral" se quiser).
  if (req.body.mapaVenuePdf !== undefined) {
    if (req.body.mapaVenuePdf && req.body.mapaVenuePdf.length > 8_000_000) return res.status(400).json({ error: 'Arquivo do mapa muito grande (máximo ~6MB). Tente comprimir o PDF antes de subir.' });
    if (req.body.mapaVenuePdf && !req.body.mapaVenuePdf.startsWith('data:application/pdf') && !req.body.mapaVenuePdf.startsWith('data:image/')) return res.status(400).json({ error: 'Envie um arquivo PDF ou uma imagem.' });
    ev.mapaVenuePdf = req.body.mapaVenuePdf;
    if (!req.body.mapaVenuePdf) ev.mapaVenueZonas = []; // removeu o mapa — as zonas clicáveis não fazem mais sentido sozinhas
  }
  // Zonas clicáveis desenhadas sobre a imagem do mapa (só funciona com imagem, não com PDF nativo —
  // clique preciso em coordenadas de um PDF varia demais entre navegadores pra ser confiável).
  // Cada zona guarda posição/tamanho em PORCENTAGEM da imagem, pra funcionar em qualquer tamanho de tela.
  // A zona NÃO fica mais vinculada a um lote fixo — é só uma área com nome; o comprador escolhe qual
  // lote (tipo de ingresso) quer usar depois de clicar nela, igual já funciona no mapa de assentos.
  if (req.body.mapaVenueZonas !== undefined) {
    if (!Array.isArray(req.body.mapaVenueZonas)) return res.status(400).json({ error: 'Zonas inválidas.' });
    // Cada zona agora representa um ASSENTO INDIVIDUAL (não mais um setor inteiro) — recebe um
    // código único (mantém o antigo se já existia, pra não perder o vínculo de assentos já vendidos
    // quando o produtor edita/adiciona outras zonas). Também recebe um NÚMERO legível dentro do
    // próprio setor (ex: "Plateia 3") — só é calculado na primeira vez, depois fica fixo pra sempre
    // (mesmo editando o mapa depois), senão o número no ingresso de quem já comprou ficaria errado.
    const contadorPorSetor = {};
    ev.mapaVenueZonas = req.body.mapaVenueZonas.map(z => {
      const label = sanitize(z.label || '', 40);
      let numero = parseInt(z.numero) || null;
      if (!numero) {
        contadorPorSetor[label] = (contadorPorSetor[label] || 0) + 1;
        numero = contadorPorSetor[label];
      } else {
        contadorPorSetor[label] = Math.max(contadorPorSetor[label] || 0, numero);
      }
      return {
        // Corrigido: um bug em algum ponto anterior deixava passar a PALAVRA "undefined" como se
        // fosse um ID válido (ela bate com o padrão de letras/números da regex) — isso fazia várias
        // áreas sem ID de verdade colapsarem pro mesmo identificador, aparecendo todas como ocupadas
        // ao mesmo tempo pra qualquer comprador. Agora rejeitamos essas palavras explicitamente.
        id: (z.id && !['undefined', 'null', 'nan'].includes(String(z.id).toLowerCase()) && /^[a-zA-Z0-9_-]{1,60}$/.test(z.id)) ? z.id : uuidv4(),
        x: Math.max(0, Math.min(100, parseFloat(z.x) || 0)),
        y: Math.max(0, Math.min(100, parseFloat(z.y) || 0)),
        w: Math.max(0.5, Math.min(100, parseFloat(z.w) || 1)),
        h: Math.max(0.5, Math.min(100, parseFloat(z.h) || 1)),
        label, numero
      };
    }).filter(z => z.label);
  }
  if (req.body.videoUrl !== undefined) ev.videoUrl = req.body.videoUrl && extrairYoutubeId(req.body.videoUrl) ? sanitize(req.body.videoUrl, 200) : '';
  if (req.body.cores) ev.cores = req.body.cores;
  ev.updatedAt = new Date().toISOString();
  persistEventos();
  res.json({ evento: ev });
});

// ── DETECÇÃO AUTOMÁTICA DE ASSENTOS NO MAPA (por cor) ──────────────────────
// Em vez do produtor desenhar cada área manualmente (o que causava desalinhamento), o sistema
// localiza cada bolinha colorida na própria imagem do mapa — a posição vem direto da imagem real,
// nunca fica desalinhada. O produtor só precisa indicar QUAL COR representa cada setor.
async function detectarBlobsPorCor(imagemBase64, coresSetor) {
  const base64Limpo = imagemBase64.replace(/^data:image\/\w+;base64,/, '');
  const buffer = Buffer.from(base64Limpo, 'base64');
  const img = await Jimp.read(buffer);
  const { width, height } = img.bitmap;
  const TOLERANCIA = 22;
  const AREA_MINIMA = 60; // em pixels — ajustado proporcionalmente pelo tamanho da imagem mais abaixo
  const areaMinimaAjustada = Math.max(30, Math.round(AREA_MINIMA * (width * height) / (1974 * 838)));

  function corProxima(r, g, b, ref) {
    return Math.abs(r - ref[0]) <= TOLERANCIA && Math.abs(g - ref[1]) <= TOLERANCIA && Math.abs(b - ref[2]) <= TOLERANCIA;
  }
  function construirMascara(refCor) {
    const mascara = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        const r = img.bitmap.data[idx], g = img.bitmap.data[idx + 1], b = img.bitmap.data[idx + 2];
        if (corProxima(r, g, b, refCor)) mascara[y * width + x] = 1;
      }
    }
    return mascara;
  }
  function encontrarBlobs(mascara) {
    const visitado = new Uint8Array(width * height);
    const blobs = [];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (mascara[idx] && !visitado[idx]) {
          const fila = [[x, y]];
          visitado[idx] = 1;
          let somaX = 0, somaY = 0, contagem = 0, minX = x, maxX = x, minY = y, maxY = y;
          while (fila.length) {
            const [cx, cy] = fila.pop();
            somaX += cx; somaY += cy; contagem++;
            if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
            if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;
            const vizinhos = [[cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]];
            for (const [nx, ny] of vizinhos) {
              if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
              const nidx = ny * width + nx;
              if (mascara[nidx] && !visitado[nidx]) { visitado[nidx] = 1; fila.push([nx, ny]); }
            }
          }
          if (contagem >= areaMinimaAjustada) {
            blobs.push({ cx: somaX / contagem, cy: somaY / contagem, raio: Math.max(maxX - minX, maxY - minY) / 2 });
          }
        }
      }
    }
    return blobs;
  }

  const resultado = {};
  for (const setor of coresSetor) {
    const mascara = construirMascara(setor.cor);
    const blobs = encontrarBlobs(mascara);
    resultado[setor.label] = blobs.map(b => ({
      x: Math.round((b.cx / width) * 10000) / 100,
      y: Math.round((b.cy / height) * 10000) / 100,
      w: Math.round(((b.raio * 2) / width) * 10000) / 100,
      h: Math.round(((b.raio * 2) / height) * 10000) / 100,
    }));
  }
  return resultado;
}
// Recebe até 8 cores de referência (RGB), detecta e devolve a CONTAGEM por setor pra o produtor
// revisar antes de confirmar — não salva nada ainda nessa etapa.
app.post('/api/eventos/:id/detectar-assentos', auth, async (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  if (!ev.mapaVenuePdf || !ev.mapaVenuePdf.startsWith('data:image/')) return res.status(400).json({ error: 'Suba uma imagem do mapa primeiro.' });
  const { setores } = req.body; // [{ label, cor:[r,g,b] }]
  if (!Array.isArray(setores) || !setores.length) return res.status(400).json({ error: 'Informe ao menos um setor com sua cor.' });
  const coresValidas = setores.slice(0, 8).map(s => ({
    label: sanitize(s.label || '', 40),
    cor: Array.isArray(s.cor) && s.cor.length === 3 ? s.cor.map(v => Math.max(0, Math.min(255, parseInt(v) || 0))) : [0, 0, 0]
  })).filter(s => s.label);
  try {
    const resultado = await detectarBlobsPorCor(ev.mapaVenuePdf, coresValidas);
    res.json({ resultado });
  } catch (e) {
    console.error('Erro na detecção automática de assentos:', e.message);
    res.status(500).json({ error: 'Não foi possível processar a imagem. Tente uma imagem em melhor qualidade ou desenhe manualmente.' });
  }
});
// Confirma a detecção e SALVA como zonas de verdade (mesmo formato usado pelo desenho manual) —
// cada bolinha detectada recebe um ID único e numeração sequencial dentro do próprio setor.
app.post('/api/eventos/:id/confirmar-assentos-detectados', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const { resultado } = req.body; // { "Plateia": [{x,y,w,h}, ...], ... }
  if (!resultado || typeof resultado !== 'object') return res.status(400).json({ error: 'Dados de detecção inválidos.' });
  const novasZonas = [];
  for (const [label, pontos] of Object.entries(resultado)) {
    const labelLimpo = sanitize(label || '', 40);
    if (!labelLimpo || !Array.isArray(pontos)) continue;
    pontos.forEach((p, i) => {
      novasZonas.push({
        id: uuidv4(),
        x: Math.max(0, Math.min(100, parseFloat(p.x) || 0)),
        y: Math.max(0, Math.min(100, parseFloat(p.y) || 0)),
        w: Math.max(0.3, Math.min(100, parseFloat(p.w) || 1)),
        h: Math.max(0.3, Math.min(100, parseFloat(p.h) || 1)),
        label: labelLimpo, numero: i + 1
      });
    });
  }
  if (!novasZonas.length) return res.status(400).json({ error: 'Nenhum assento pra salvar.' });
  // Substitui as zonas antigas por essas — feito com cautela: só chega até aqui depois do produtor
  // já ter revisado a contagem detectada e confirmado explicitamente na tela.
  ev.mapaVenueZonas = novasZonas;
  persistEventos();
  registrarAuditoria(req.user, 'detectou_assentos_automaticamente', { eventoId: ev.id, totalAssentos: novasZonas.length });
  res.json({ ok: true, totalAssentos: novasZonas.length });
});


app.patch('/api/eventos/:id/mapa-assentos', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const { ativo, palco, setores } = req.body;
  if (!ev.mapaAssentos) ev.mapaAssentos = { ativo: false, palco: 'PALCO', setores: [] };
  if (ativo !== undefined) ev.mapaAssentos.ativo = !!ativo;
  if (palco !== undefined) ev.mapaAssentos.palco = sanitize(palco, 40);
  if (Array.isArray(setores)) {
    ev.mapaAssentos.setores = setores.map(s => ({
      id: s.id || uuidv4(), nome: sanitize(s.nome || 'Setor', 40), loteId: s.loteId || '',
      linhas: Math.max(1, Math.min(30, parseInt(s.linhas) || 1)),
      assentosPorLinha: Math.max(1, Math.min(40, parseInt(s.assentosPorLinha) || 1)),
      cor: sanitize(s.cor || '#C47B14', 10)
    }));
  }
  ev.updatedAt = new Date().toISOString();
  persistEventos();
  res.json({ evento: ev });
});

// ── MAPA DE ASSENTOS v2 — SEÇÕES RETAS E CURVAS ──────────────────────────
// Reconstrução completa do mapa de assentos: em vez de tentar detectar pontos numa imagem (frágil,
// desalinha fácil) ou de uma grade única e reta, o produtor desenha SEÇÕES — cada uma reta ou em
// curva/leque — que juntas formam o layout completo do local. A foto original (se houver) fica só
// como referência visual por baixo, nunca é usada pra calcular posição de assento.
app.patch('/api/eventos/:id/mapa-secoes', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const { ativo, palco, secoes } = req.body;
  if (!ev.mapaSecoes) ev.mapaSecoes = { ativo: false, palco: 'PALCO', secoes: [] };
  if (ativo !== undefined) ev.mapaSecoes.ativo = !!ativo;
  if (palco !== undefined) ev.mapaSecoes.palco = sanitize(palco, 40);
  if (Array.isArray(secoes)) {
    ev.mapaSecoes.secoes = secoes.slice(0, 30).map(s => {
      const base = {
        id: (s.id && /^[a-zA-Z0-9_-]{1,60}$/.test(s.id) && !['undefined', 'null', 'nan'].includes(String(s.id).toLowerCase())) ? s.id : uuidv4(),
        nome: sanitize(s.nome || 'Setor', 40),
        loteId: sanitize(s.loteId || '', 60),
        cor: /^#[0-9A-Fa-f]{6}$/.test(s.cor || '') ? s.cor : '#C47B14',
        tipo: s.tipo === 'curva' ? 'curva' : 'reta',
        linhas: Math.max(1, Math.min(30, parseInt(s.linhas) || 1)),
        assentosPorLinha: Math.max(1, Math.min(50, parseInt(s.assentosPorLinha) || 1)),
      };
      if (base.tipo === 'curva') {
        return {
          ...base,
          centroX: Math.max(-50, Math.min(150, parseFloat(s.centroX) || 50)),
          centroY: Math.max(-50, Math.min(150, parseFloat(s.centroY) || 50)),
          raioInicial: Math.max(1, Math.min(200, parseFloat(s.raioInicial) || 15)),
          espacamentoFileiras: Math.max(1, Math.min(50, parseFloat(s.espacamentoFileiras) || 6)),
          anguloInicio: ((parseFloat(s.anguloInicio) || 0) % 360),
          anguloTotal: Math.max(1, Math.min(359, parseFloat(s.anguloTotal) || 90)),
        };
      }
      return {
        ...base,
        x: Math.max(-50, Math.min(150, parseFloat(s.x) || 50)),
        y: Math.max(-50, Math.min(150, parseFloat(s.y) || 50)),
        largura: Math.max(1, Math.min(200, parseFloat(s.largura) || 20)),
        altura: Math.max(1, Math.min(200, parseFloat(s.altura) || 10)),
        rotacao: ((parseFloat(s.rotacao) || 0) % 360),
      };
    });
  }
  ev.updatedAt = new Date().toISOString();
  persistEventos();
  res.json({ evento: ev });
});

// ── CONVERSÃO PRETO E BRANCO + REGIÕES COLORIDAS POR SETOR ───────────────────────
// Pega a foto real do local e remove as cores originais (que causavam confusão — cada casa de show
// usa uma paleta diferente) — o produtor então desenha uma REGIÃO (polígono) por setor em cima
// dessa versão em P&B, escolhendo a cor que quiser. Os assentos individuais clicáveis continuam
// vindo do sistema de seções (matemática), essa região é só o fundo visual pra bater com a foto real.
app.post('/api/eventos/:id/converter-mapa-pb', auth, async (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  if (!ev.mapaVenuePdf || !ev.mapaVenuePdf.startsWith('data:image/')) return res.status(400).json({ error: 'Suba uma imagem do mapa primeiro.' });
  try {
    const base64Limpo = ev.mapaVenuePdf.replace(/^data:image\/\w+;base64,/, '');
    const buffer = Buffer.from(base64Limpo, 'base64');
    const img = await Jimp.read(buffer);
    img.greyscale();
    const saida = await img.getBase64('image/png');
    ev.mapaVenuePb = saida;
    persistEventos();
    res.json({ ok: true, mapaVenuePb: saida });
  } catch (e) {
    console.error('Erro ao converter mapa pra P&B:', e.message);
    res.status(500).json({ error: 'Não foi possível processar essa imagem.' });
  }
});
app.patch('/api/eventos/:id/mapa-regioes', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const { regioes } = req.body;
  if (Array.isArray(regioes)) {
    ev.mapaRegioes = regioes.slice(0, 20).map(r => ({
      id: (r.id && /^[a-zA-Z0-9_-]{1,60}$/.test(r.id) && !['undefined', 'null'].includes(String(r.id).toLowerCase())) ? r.id : uuidv4(),
      nome: sanitize(r.nome || 'Setor', 40),
      cor: /^#[0-9A-Fa-f]{6}$/.test(r.cor || '') ? r.cor : '#C47B14',
      pontos: Array.isArray(r.pontos) ? r.pontos.slice(0, 30).map(p => ({
        x: Math.max(0, Math.min(100, parseFloat(p.x) || 0)),
        y: Math.max(0, Math.min(100, parseFloat(p.y) || 0)),
      })) : []
    })).filter(r => r.pontos.length >= 3);
  }
  ev.updatedAt = new Date().toISOString();
  persistEventos();
  res.json({ evento: ev });
});

// ── IMPORTAÇÃO DE ASSENTOS POR TEXTO ─────────────────────────────────────
// Jeito mais direto de definir o mapa: em vez de desenhar ou configurar curva, o produtor escreve
// uma lista (Setor / Fileira / Mesa + números dos assentos) e o sistema calcula a posição de cada
// um automaticamente. Fileiras ficam em linha reta; mesas ficam num círculo (como gente sentada
// em volta de uma mesa de verdade). Sem desenho manual, sem coordenar nada na mão.
function parseTextoAssentos(texto) {
  const linhas = texto.split('\n').map(l => l.trim()).filter(Boolean);
  const setores = [];
  let setorAtual = null;
  for (const linha of linhas) {
    const matchSetor = linha.match(/^setor\s*:\s*(.+)$/i);
    if (matchSetor) { setorAtual = { nome: matchSetor[1].trim(), grupos: [] }; setores.push(setorAtual); continue; }
    const matchGrupo = linha.match(/^(fileira|mesa)\s+([^:]+)\s*:\s*(.+)$/i);
    if (matchGrupo && setorAtual) {
      const numeros = matchGrupo[3].split(',').map(n => n.trim()).filter(Boolean);
      setorAtual.grupos.push({ tipo: matchGrupo[1].toLowerCase(), label: matchGrupo[2].trim(), numeros });
    }
  }
  return setores;
}
function calcularLayoutTexto(setores) {
  const assentos = [];
  const alturaSetorPct = 100 / Math.max(setores.length, 1);
  setores.forEach((setor, si) => {
    const topoSetor = si * alturaSetorPct;
    const alturaGrupoPct = alturaSetorPct / Math.max(setor.grupos.length, 1);
    setor.grupos.forEach((grupo, gi) => {
      const centroYGrupo = topoSetor + gi * alturaGrupoPct + alturaGrupoPct / 2;
      const n = grupo.numeros.length;
      if (grupo.tipo === 'fileira') {
        grupo.numeros.forEach((numero, i) => {
          const x = n > 1 ? 10 + (i / (n - 1)) * 80 : 50;
          assentos.push({ setorNome: setor.nome, grupoLabel: grupo.label, numeroOriginal: numero, x, y: centroYGrupo });
        });
      } else if (grupo.tipo === 'mesa') {
        const raioMesa = Math.min(3.5, alturaGrupoPct * 0.35);
        grupo.numeros.forEach((numero, i) => {
          const anguloRad = (i / n) * 360 * Math.PI / 180;
          const x = 50 + raioMesa * 3 * Math.sin(anguloRad);
          const y = centroYGrupo + raioMesa * Math.cos(anguloRad);
          assentos.push({ setorNome: setor.nome, grupoLabel: grupo.label, numeroOriginal: numero, x, y });
        });
      }
    });
  });
  return assentos;
}
app.post('/api/eventos/:id/importar-assentos-texto', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const { texto } = req.body;
  if (!texto || !texto.trim()) return res.status(400).json({ error: 'Cole o texto com a estrutura dos assentos.' });
  const setores = parseTextoAssentos(texto);
  if (!setores.length) return res.status(400).json({ error: 'Não consegui encontrar nenhum "Setor:" no texto. Confere o formato.' });
  const assentosCalculados = calcularLayoutTexto(setores);
  if (!assentosCalculados.length) return res.status(400).json({ error: 'Nenhum assento encontrado dentro dos setores — confere se tem linhas "Fileira X: 1,2,3" ou "Mesa X: 1,2,3".' });
  // Só devolve pra revisão — quem confirma de fato é a rota que já existia de salvar zonas.
  const resumo = setores.map(s => ({ nome: s.nome, totalAssentos: s.grupos.reduce((sum, g) => sum + g.numeros.length, 0) }));
  res.json({
    resumo,
    totalGeral: assentosCalculados.length,
    zonas: assentosCalculados.map(a => ({
      x: Math.round(a.x * 100) / 100, y: Math.round(a.y * 100) / 100, w: 2, h: 3,
      label: a.setorNome, numero: a.numeroOriginal, grupo: a.grupoLabel
    }))
  });
});

app.patch('/api/eventos/:id/publicar', auth, async (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const estavaPublicado = ev.status === 'publicado';
  ev.status = req.body.publicar ? 'publicado' : 'rascunho';
  ev.updatedAt = new Date().toISOString();
  // Avisa os seguidores só na primeira vez que o evento é publicado — evita notificar de novo
  // toda vez que o produtor despublica/republica o mesmo evento.
  if (ev.status === 'publicado' && !estavaPublicado && !ev.notificacaoSeguidoresEnviada) {
    ev.notificacaoSeguidoresEnviada = true;
    persistEventos();
    res.json({ evento: ev });
    const proto = req.get('x-forwarded-proto') || 'https';
    const baseUrl = `${proto}://${req.get('host')}`;
    notificarSeguidoresNovoEvento(ev, req.user, baseUrl).catch(e => console.error('Erro ao notificar seguidores:', e.message));
    return;
  }
  persistEventos();
  res.json({ evento: ev });
});

// Cancela o evento — diferente de despublicar (rascunho): cancelado é definitivo pro público e some
// da lista "Ativos" do produtor, indo pra aba "Cancelados". Continua existindo (pedidos/ingressos
// não são apagados), só não aceita mais vendas novas nem aparece na home.
app.patch('/api/eventos/:id/cancelar', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  if (ev.status === 'cancelado') return res.json({ evento: ev });
  ev.status = 'cancelado';
  ev.motivoCancelamento = sanitize(req.body.motivo || '', 300);
  ev.updatedAt = new Date().toISOString();
  persistEventos();
  registrarAuditoria(req.user, 'cancelou_evento', { eventoId: ev.id, eventoNome: ev.nome });
  res.json({ evento: ev });
});

app.delete('/api/eventos/:id', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  EVENTOS = EVENTOS.filter(e => e.id !== req.params.id);
  delete db.ticketSlugs[ev.slug];
  saveDB(db); persistEventos();
  res.json({ ok: true });
});

app.post('/api/eventos/:id/duplicar', auth, (req, res) => {
  const original = eventoDoUsuario(req.params.id, req.user.id);
  if (!original) return res.status(404).json({ error: 'Evento não encontrado.' });
  const slugsExistentes = Object.keys(db.ticketSlugs);
  const novoNome = original.nome + ' (cópia)';
  const slug = gerarSlugUnico(novoNome, slugsExistentes);
  const copia = {
    ...JSON.parse(JSON.stringify(original)),
    id: uuidv4(), slug, nome: novoNome, status: 'rascunho',
    lotes: original.lotes.map(l => ({ ...l, id: uuidv4(), vendidos: 0 })),
    cupons: original.cupons.map(c => ({ ...c, id: uuidv4(), usosAtuais: 0 })),
    promoters: original.promoters.map(p => ({ ...p, id: uuidv4(), codigoRef: gerarCodigoPromoter(), vendas: 0, receita: 0 })),
    assentosOcupados: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
  };
  // Reaplica os novos IDs de lote nos setores do mapa de assentos (senão ficam apontando pro lote antigo)
  if (copia.mapaAssentos?.setores?.length) {
    copia.mapaAssentos.setores = copia.mapaAssentos.setores.map((s, i) => ({ ...s, id: uuidv4(), loteId: copia.lotes[original.lotes.findIndex(l => l.id === s.loteId)]?.id || copia.lotes[0]?.id || '' }));
  }
  // Cupons restritos a lotes: aponta pros NOVOS ids dos lotes copiados (senão ficariam ligados ao evento antigo)
  copia.cupons = copia.cupons.map(c => ({ ...c, lotesIds: (c.lotesIds || []).map(oldId => { const i = original.lotes.findIndex(l => l.id === oldId); return i >= 0 ? copia.lotes[i].id : null; }).filter(Boolean) }));
  EVENTOS.push(copia);
  db.ticketSlugs[slug] = { userId: req.user.id, eventoId: copia.id };
  saveDB(db); persistEventos();
  res.status(201).json({ evento: copia });
});

// ── LOTES ──
app.patch('/api/eventos/:id/lotes', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  if (!Array.isArray(req.body.lotes)) return res.status(400).json({ error: 'Lotes inválidos.' });
  // Imagem opcional por lote — útil pra vender merchandising (camiseta, produto, etc) junto com o
  // ingresso. Limite de tamanho generoso (~2MB em base64) pra não pesar demais no armazenamento.
  for (const l of req.body.lotes) {
    if (l.imagemUrl && l.imagemUrl.length > 2_800_000) return res.status(400).json({ error: `Imagem do lote "${l.nome || ''}" muito grande. Tente uma imagem menor.` });
  }
  const novosLotes = req.body.lotes.map(l => ({
    id: l.id || uuidv4(), nome: sanitize(l.nome || 'Lote', 60),
    preco: l.cortesia ? 0 : Math.max(0, parseFloat(l.preco) || 0),
    qtdTotal: Math.max(0, parseInt(l.qtdTotal) || 0), vendidos: parseInt(l.vendidos) || 0,
    ativo: l.ativo !== false, cortesia: !!l.cortesia, exclusivoPromoter: !!l.exclusivoPromoter,
    imagemUrl: (l.imagemUrl && l.imagemUrl.startsWith('data:image/')) ? l.imagemUrl : (l.imagemUrl || '')
  }));
  if (ev.capacidadeMaxima > 0) {
    const totalNovo = novosLotes.reduce((s, l) => s + l.qtdTotal, 0);
    if (totalNovo > ev.capacidadeMaxima) {
      return res.status(400).json({ error: `A soma dos lotes (${totalNovo}) ultrapassa o limite máximo de ${ev.capacidadeMaxima} ingressos definido para este evento.` });
    }
  }
  ev.lotes = novosLotes;
  ev.updatedAt = new Date().toISOString();
  persistEventos();
  res.json({ evento: ev });
});

// ── CUPONS ──
// CUPOM POR LOTE: `lotesIds` vazio = vale pra TODOS os ingressos; com ids = só pros lotes escolhidos.
// Só aceita ids que realmente existem no evento (ignora qualquer outro valor vindo do navegador).
function normalizarLotesCupom(ev, lotesIds) {
  if (!Array.isArray(lotesIds)) return [];
  const validos = new Set((ev.lotes || []).map(l => l.id));
  return [...new Set(lotesIds.map(String).filter(id => validos.has(id)))];
}
// Valor dos itens do carrinho que o cupom realmente cobre (todos, ou só os dos lotes escolhidos).
function baseDescontoCupom(cupom, itensDetalhados) {
  const restrito = Array.isArray(cupom.lotesIds) && cupom.lotesIds.length > 0;
  return itensDetalhados
    .filter(it => !restrito || cupom.lotesIds.includes(it.loteId))
    .reduce((s, it) => s + (it.precoUnit || 0) * (it.qtd || 0), 0);
}
app.post('/api/eventos/:id/cupons', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const { codigo, tipo, valor, usosMax } = req.body;
  if (!codigo || !tipo || !valor) return res.status(400).json({ error: 'Preencha código, tipo e valor.' });
  const lotesIdsCupom = normalizarLotesCupom(ev, req.body.lotesIds);
  const codigoNorm = sanitize(codigo, 30).toUpperCase();
  if (ev.cupons.find(c => c.codigo === codigoNorm)) return res.status(400).json({ error: 'Já existe um cupom com esse código.' });
  ev.cupons.push({ id: uuidv4(), codigo: codigoNorm, tipo: tipo === 'fixo' ? 'fixo' : 'percentual', valor: Math.max(0, parseFloat(valor) || 0), usosMax: parseInt(usosMax) || 0, usosAtuais: 0, ativo: true, lotesIds: lotesIdsCupom, createdAt: new Date().toISOString() });
  ev.updatedAt = new Date().toISOString();
  persistEventos();
  res.status(201).json({ evento: ev });
});
app.patch('/api/eventos/:id/cupons/:cupomId', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const c = ev.cupons.find(x => x.id === req.params.cupomId);
  if (!c) return res.status(404).json({ error: 'Cupom não encontrado.' });
  if (req.body.ativo !== undefined) c.ativo = !!req.body.ativo;
  if (req.body.usosMax !== undefined) c.usosMax = parseInt(req.body.usosMax) || 0;
  if (req.body.lotesIds !== undefined) c.lotesIds = normalizarLotesCupom(ev, req.body.lotesIds);
  persistEventos();
  res.json({ evento: ev });
});
app.delete('/api/eventos/:id/cupons/:cupomId', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  ev.cupons = ev.cupons.filter(c => c.id !== req.params.cupomId);
  persistEventos();
  res.json({ evento: ev });
});

// ── PROMOTERS ──
app.post('/api/eventos/:id/promoters', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const { nome, email, comissaoPercentual } = req.body;
  if (!nome) return res.status(400).json({ error: 'Nome do promoter obrigatório.' });
  ev.promoters.push({
    id: uuidv4(), nome: sanitize(nome, 100), email: sanitize(email || '', 150),
    codigoRef: gerarCodigoPromoter(), comissaoPercentual: Math.max(0, Math.min(100, parseFloat(comissaoPercentual) || 10)),
    vendas: 0, receita: 0, ativo: true, createdAt: new Date().toISOString()
  });
  ev.updatedAt = new Date().toISOString();
  persistEventos();
  res.status(201).json({ evento: ev });
});
app.patch('/api/eventos/:id/promoters/:promoterId', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const p = ev.promoters.find(x => x.id === req.params.promoterId);
  if (!p) return res.status(404).json({ error: 'Promoter não encontrado.' });
  if (req.body.nome) p.nome = sanitize(req.body.nome, 100);
  if (req.body.comissaoPercentual !== undefined) p.comissaoPercentual = Math.max(0, Math.min(100, parseFloat(req.body.comissaoPercentual) || 0));
  if (req.body.ativo !== undefined) p.ativo = !!req.body.ativo;
  persistEventos();
  res.json({ evento: ev });
});
app.delete('/api/eventos/:id/promoters/:promoterId', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  ev.promoters = ev.promoters.filter(p => p.id !== req.params.promoterId);
  persistEventos();
  res.json({ evento: ev });
});

// ── PIXELS / ANALYTICS ──
app.patch('/api/eventos/:id/pixels', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const { metaPixelId, tiktokPixelId, gaMeasurementId, googleAdsConversionId, googleAdsConversionLabel } = req.body;
  ev.pixels = {
    metaPixelId: sanitize(metaPixelId || '', 40), tiktokPixelId: sanitize(tiktokPixelId || '', 40),
    gaMeasurementId: sanitize(gaMeasurementId || '', 40), googleAdsConversionId: sanitize(googleAdsConversionId || '', 40),
    googleAdsConversionLabel: sanitize(googleAdsConversionLabel || '', 60)
  };
  ev.updatedAt = new Date().toISOString();
  persistEventos();
  res.json({ evento: ev });
});

// ════════════════════════════════════════════════════════
// SALDO E ADIANTAMENTO (repasse manual via PIX pelo administrador)
// ════════════════════════════════════════════════════════
function calcularSaldoProdutor(userId) {
  const eventosDoProdutor = EVENTOS.filter(e => e.organizadorId === userId).map(e => e.id);
  const pedidosPagos = PEDIDOS.filter(p => eventosDoProdutor.includes(p.eventoId) && p.status === 'pago');
  const saldoBruto = pedidosPagos.reduce((s, p) => s + (p.valorIngressos !== undefined ? p.valorIngressos : (p.total - ((p.taxaAdministrativa !== undefined ? p.taxaAdministrativa : (p.marketplaceFee || 0))))), 0);
  const meusAdiantamentos = ADIANTAMENTOS.filter(a => a.produtorId === userId);
  const totalJaPago = meusAdiantamentos.filter(a => a.status === 'pago').reduce((s, a) => s + a.valor, 0);
  const totalPendente = meusAdiantamentos.filter(a => a.status === 'pendente').reduce((s, a) => s + a.valor, 0);
  const saldoDisponivel = Math.max(0, Math.round((saldoBruto - totalJaPago - totalPendente) * 100) / 100);
  return { saldoBruto, totalJaPago, totalPendente, saldoDisponivel };
}
// Mesmo cálculo, mas restrito a UM evento específico — é o que passou a valer pra pedir
// adiantamento, já que agora a solicitação é feita dentro de cada evento, não mais de forma geral
// somando todos os eventos do produtor de uma vez.
function calcularSaldoEvento(eventoId) {
  const pedidosPagos = PEDIDOS.filter(p => p.eventoId === eventoId && p.status === 'pago');
  const totalVendido = pedidosPagos.reduce((s, p) => s + (p.valorIngressos !== undefined ? p.valorIngressos : (p.total - ((p.taxaAdministrativa !== undefined ? p.taxaAdministrativa : (p.marketplaceFee || 0))))), 0);
  const adiantamentosDoEvento = ADIANTAMENTOS.filter(a => a.eventoId === eventoId);
  const totalJaPago = adiantamentosDoEvento.filter(a => a.status === 'pago').reduce((s, a) => s + a.valor, 0);
  const totalPendente = adiantamentosDoEvento.filter(a => a.status === 'pendente').reduce((s, a) => s + a.valor, 0);
  const saldoDisponivel = Math.max(0, Math.round((totalVendido - totalJaPago - totalPendente) * 100) / 100);
  return { totalVendido: Math.round(totalVendido * 100) / 100, totalJaPago, totalPendente, saldoDisponivel };
}

app.get('/api/produtor/saldo', auth, organizadorOnly, (req, res) => {
  res.json(calcularSaldoProdutor(req.user.id));
});

app.get('/api/produtor/adiantamentos', auth, organizadorOnly, (req, res) => {
  const lista = ADIANTAMENTOS.filter(a => a.produtorId === req.user.id).sort((a, b) => new Date(b.solicitadoEm) - new Date(a.solicitadoEm));
  res.json({ adiantamentos: lista });
});

app.post('/api/produtor/adiantamento', auth, organizadorOnly, (req, res) => {
  // Antecipação só é liberada pra produtores que têm contrato com a gente — precisa ter sido
  // habilitado manualmente pelo admin (aba Produtores). Sem isso, a rota fica bloqueada mesmo pra
  // quem tenta chamar direto pela API.
  if (!req.user.podeAntecipar) return res.status(403).json({ error: 'A antecipação de recebíveis está disponível apenas para produtores com contrato ativo com a Lota. Entre em contato com o suporte pra saber mais.' });
  const ev = eventoDoUsuario(req.body.eventoId, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const valor = Math.round((parseFloat(req.body.valor) || 0) * 100) / 100;
  if (valor <= 0) return res.status(400).json({ error: 'Informe um valor válido.' });
  if (!req.user.pagamentoInfo?.chavePix) return res.status(400).json({ error: 'Cadastre sua chave PIX no perfil antes de solicitar um adiantamento.' });
  if (!req.user.cpfCnpj) return res.status(400).json({ error: 'Cadastre seu CPF/CNPJ no perfil antes de solicitar um adiantamento.' });
  // A partir de agora, o saldo disponível é calculado só com base nesse evento específico — não
  // soma mais as vendas de todos os eventos do produtor juntas.
  const { saldoDisponivel } = calcularSaldoEvento(ev.id);
  if (valor > saldoDisponivel) return res.status(400).json({ error: `Valor solicitado maior que o saldo disponível deste evento (R$ ${saldoDisponivel.toFixed(2)}).` });
  const agora = new Date();
  const prazoLimite = new Date(agora.getTime() + 2 * 24 * 60 * 60 * 1000); // 2 dias
  const adiantamento = {
    id: uuidv4(), produtorId: req.user.id, eventoId: ev.id, eventoNome: ev.nome, valor,
    chavePix: req.user.pagamentoInfo.chavePix, tipoChavePix: req.user.pagamentoInfo.tipoChavePix,
    nomeTitular: req.user.pagamentoInfo.nomeTitular, cpfCnpj: req.user.cpfCnpj,
    nomeBanco: req.user.pagamentoInfo.nomeBanco || '', numeroAgencia: req.user.pagamentoInfo.numeroAgencia || '', tipoConta: req.user.pagamentoInfo.tipoConta || '',
    status: 'pendente', solicitadoEm: agora.toISOString(), prazoLimite: prazoLimite.toISOString(),
    pagoEm: null, observacoesAdmin: '', comprovanteUrl: ''
  };
  ADIANTAMENTOS.push(adiantamento);
  persistAdiantamentos();
  res.status(201).json({ adiantamento });
});
// Visão de adiantamentos e saldo restrita a UM evento — usada dentro da própria página do evento.
app.get('/api/eventos/:id/saldo', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  res.json(calcularSaldoEvento(ev.id));
});
app.get('/api/eventos/:id/adiantamentos', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const lista = ADIANTAMENTOS.filter(a => a.eventoId === ev.id).sort((a, b) => new Date(b.solicitadoEm) - new Date(a.solicitadoEm));
  res.json({ adiantamentos: lista });
});

// Mensagens do formulário de contato que mencionaram ESSE evento especificamente (o comprador
// escolhe o evento na hora de mandar a mensagem, ou ela vem do botão flutuante da página do evento).
app.get('/api/eventos/:id/mensagens', auth, (req, res) => {
  const ev = eventoVisivelPara(req.params.id, req.user);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const lista = MENSAGENS.filter(m => m.eventoSlug === ev.slug).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json({ mensagens: lista });
});
app.patch('/api/eventos/:id/mensagens/:msgId', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const msg = MENSAGENS.find(m => m.id === req.params.msgId && m.eventoSlug === ev.slug);
  if (!msg) return res.status(404).json({ error: 'Mensagem não encontrada.' });
  if (req.body.respondida !== undefined) msg.respondida = !!req.body.respondida;
  persistMensagens();
  res.json({ ok: true, mensagem: msg });
});

// ── ADMIN — processar adiantamentos ──
app.get('/api/admin/adiantamentos', auth, adminOnly, (req, res) => {
  const lista = ADIANTAMENTOS.map(a => {
    const produtor = db.users.find(u => u.id === a.produtorId);
    return { ...a, produtorNome: produtor?.nomePublico || produtor?.nome || '—', produtorEmail: produtor?.email || '—' };
  }).sort((a, b) => new Date(b.solicitadoEm) - new Date(a.solicitadoEm));
  res.json({ adiantamentos: lista });
});

app.patch('/api/admin/adiantamentos/:id', auth, adminOnly, (req, res) => {
  const a = ADIANTAMENTOS.find(x => x.id === req.params.id);
  if (!a) return res.status(404).json({ error: 'Pedido de adiantamento não encontrado.' });
  const { status, observacoes, comprovanteUrl } = req.body;
  if (!['pago', 'recusado'].includes(status)) return res.status(400).json({ error: 'Status inválido.' });
  if (status === 'pago' && comprovanteUrl) a.comprovanteUrl = sanitizeImagem(comprovanteUrl);
  a.status = status;
  if (status === 'pago') a.pagoEm = new Date().toISOString();
  if (observacoes !== undefined) a.observacoesAdmin = sanitize(observacoes, 300);
  persistAdiantamentos();
  res.json({ ok: true, adiantamento: a });
});

// ════════════════════════════════════════════════════════
// RELATÓRIOS, PARTICIPANTES, BORDERÔ
// ════════════════════════════════════════════════════════
app.get('/api/eventos/:id/pedidos', auth, (req, res) => {
  const ev = eventoVisivelPara(req.params.id, req.user);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  res.json({ pedidos: PEDIDOS.filter(p => p.eventoId === ev.id) });
});

// ── CANCELAMENTO / REEMBOLSO DE PEDIDO ──
app.post('/api/eventos/:id/pedidos/:pedidoId/reembolsar', auth, adminOnly, async (req, res) => {
  const ev = EVENTOS.find(e => e.id === req.params.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const pedido = PEDIDOS.find(p => p.id === req.params.pedidoId && p.eventoId === ev.id);
  if (!pedido) return res.status(404).json({ error: 'Pedido não encontrado.' });
  if (pedido.status !== 'pago') return res.status(400).json({ error: 'Somente pedidos pagos podem ser reembolsados.' });

  // Cortesia ou pagamento simulado — não envolve dinheiro real, só cancela localmente
  const semPagamentoReal = pedido.mpPaymentId === 'CORTESIA' || String(pedido.mpPaymentId || '').startsWith('SIMULADO');

  if (!semPagamentoReal) {
    if (pedido.provedorPagamento === 'asaas') {
      if (!ASAAS_API_KEY) return res.status(500).json({ error: 'Asaas não configurado no servidor.' });
      // Se o pagamento foi feito parcelado no cartão, o Asaas trata cada parcela como uma "cobrança"
      // vinculada a um grupo maior (parcelamento) — e recusa estornar uma cobrança individual dentro
      // desse grupo, exigindo o endpoint específico de estorno de PARCELAMENTO em vez do de cobrança
      // avulsa. Por isso, primeiro consultamos o pagamento pra saber se ele pertence a um parcelamento.
      const consultaPagamento = await asaasFetch(`/payments/${pedido.mpPaymentId}`);
      const idParcelamento = consultaPagamento.ok ? consultaPagamento.data.installment : null;
      const endpointEstorno = idParcelamento ? `/installments/${idParcelamento}/refund` : `/payments/${pedido.mpPaymentId}/refund`;
      const estorno = await asaasFetch(endpointEstorno, { method: 'POST' });
      if (!estorno.ok) return res.status(400).json({ error: estorno.data.errors?.[0]?.description || 'Erro ao processar reembolso no Asaas.' });
    } else {
      if (!MP_PLATFORM_TOKEN) return res.status(500).json({ error: 'Mercado Pago não configurado no servidor.' });
      try {
        const refResp = await fetch(`${MP_API}/v1/payments/${pedido.mpPaymentId}/refunds`, {
          method: 'POST', headers: { 'Authorization': `Bearer ${MP_PLATFORM_TOKEN}`, 'Content-Type': 'application/json', 'X-Idempotency-Key': uuidv4() },
          body: JSON.stringify({})
        });
        if (!refResp.ok) {
          const errData = await refResp.json().catch(() => ({}));
          return res.status(400).json({ error: errData.message || 'Erro ao processar reembolso no Mercado Pago.' });
        }
      } catch (e) {
        return res.status(500).json({ error: 'Erro ao conectar com o Mercado Pago: ' + e.message });
      }
    }
  }

  marcarPedidoComoReembolsado(pedido, ev);
  persistPedidos(); persistEventos();
  registrarAuditoria(req.user, 'reembolso_pedido', { pedidoId: pedido.id, eventoId: ev.id, eventoNome: ev.nome, valor: pedido.total, compradorEmail: pedido.comprador?.email });
  res.json({ ok: true, reembolsoReal: !semPagamentoReal });
});

// Atualiza o estado local (relatórios, vagas, cupons, promoters) quando um pedido é reembolsado —
// usada tanto quando reembolsamos pela nossa plataforma quanto quando detectamos, via webhook,
// que o estorno foi feito direto no site do Mercado Pago.
// Libera a reserva de estoque (vagas do lote / assento) de um pedido que NUNCA chegou a ser pago —
// recusado, cancelado ou expirado sem confirmação. Sem isso, ingressos "reservados" por tentativas
// de pagamento que não vingaram ficariam bloqueados pra sempre, mesmo sem ninguém ter pago por eles.
function liberarReservaPedido(pedido, ev) {
  if (!ev || pedido.reservaLiberada) return;
  for (const it of (pedido.itens || [])) {
    if (it.assento) {
      if (ev.assentosOcupados) ev.assentosOcupados = ev.assentosOcupados.filter(a => a !== it.assento);
    } else {
      const lote = ev.lotes.find(l => l.id === it.loteId);
      if (lote) lote.vendidos = Math.max(0, (lote.vendidos || 0) - it.qtd * pessoasPorUnidadeLote(lote.nome));
    }
  }
  pedido.reservaLiberada = true;
  persistEventos();
}

function marcarPedidoComoReembolsado(pedido, ev) {
  pedido.status = 'reembolsado';
  pedido.reembolsadoEm = new Date().toISOString();
  (pedido.tickets || []).forEach(t => { t.cancelado = true; });
  const qtdTotal = (pedido.itens || []).reduce((s, it) => s + it.qtd, 0);
  for (const it of (pedido.itens || [])) {
    const lote = ev.lotes.find(l => l.id === it.loteId);
    if (lote) lote.vendidos = Math.max(0, (lote.vendidos || 0) - it.qtd * pessoasPorUnidadeLote(lote.nome));
    if (it.assento && ev.assentosOcupados) ev.assentosOcupados = ev.assentosOcupados.filter(a => a !== it.assento);
  }
  if (pedido.cupomUsado) {
    const c = ev.cupons.find(c => c.codigo === pedido.cupomUsado);
    if (c) c.usosAtuais = Math.max(0, (c.usosAtuais || 0) - 1);
  }
  if (pedido.promoterRef) {
    const p = ev.promoters.find(p => p.id === pedido.promoterRef);
    if (p) { p.vendas = Math.max(0, (p.vendas || 0) - qtdTotal); p.receita = Math.max(0, (p.receita || 0) - pedido.total); }
  }
}

// Sincroniza manualmente o status de um pedido específico com o Mercado Pago — útil quando um
// estorno (ou outra mudança) foi feito direto no site/app deles, e nosso relatório ficou desatualizado.
app.post('/api/eventos/:id/pedidos/:pedidoId/sincronizar', auth, async (req, res) => {
  const ev = req.user.isAdmin ? EVENTOS.find(e => e.id === req.params.id) : eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const pedido = PEDIDOS.find(p => p.id === req.params.pedidoId && p.eventoId === ev.id);
  if (!pedido) return res.status(404).json({ error: 'Pedido não encontrado.' });
  if (!pedido.mpPaymentId || pedido.mpPaymentId === 'CORTESIA' || String(pedido.mpPaymentId).startsWith('SIMULADO')) {
    return res.status(400).json({ error: 'Esse pedido não tem um pagamento real pra sincronizar.' });
  }
  try {
    if (pedido.provedorPagamento === 'asaas') {
      if (!ASAAS_API_KEY) return res.status(500).json({ error: 'Asaas não configurado no servidor.' });
      if (pedido.status === 'pago') {
        // Nesse ponto, mpPaymentId já foi resolvido pro ID do pagamento real (não do checkout) —
        // consultamos ele diretamente pra ver se foi estornado.
        const consultaPagamento = await asaasFetch(`/payments/${pedido.mpPaymentId}`);
        if (!consultaPagamento.ok) return res.status(400).json({ error: 'Erro ao consultar o pagamento no Asaas.' });
        if (['REFUNDED', 'CHARGEBACK_REQUESTED'].includes(consultaPagamento.data.status)) {
          marcarPedidoComoReembolsado(pedido, ev);
          persistPedidos(); persistEventos();
          return res.json({ ok: true, atualizado: true, novoStatus: 'reembolsado' });
        }
        return res.json({ ok: true, atualizado: false, statusMercadoPago: consultaPagamento.data.status, statusAtual: pedido.status });
      }
      // Pedido ainda pendente — mpPaymentId aqui é o ID do CHECKOUT. O status do próprio Checkout é
      // o sinal mais confiável (descobrimos que o filtro "checkoutSession" às vezes não retorna
      // resultado mesmo com o pagamento já confirmado do lado do Asaas).
      const consultaCheckout = await asaasFetch(`/checkouts/${pedido.mpPaymentId}`);
      if (consultaCheckout.ok && consultaCheckout.data.status === 'PAID') {
        const proto = req.get('x-forwarded-proto') || 'https';
        await processarPagamentoAprovado(pedido, pedido.mpPaymentId, `${proto}://${req.get('host')}`);
        return res.json({ ok: true, atualizado: true, novoStatus: 'pago' });
      }
      if (consultaCheckout.ok && ['CANCELED', 'EXPIRED'].includes(consultaCheckout.data.status)) {
        return res.json({ ok: true, atualizado: false, statusMercadoPago: consultaCheckout.data.status, statusAtual: pedido.status });
      }
      // Reforço: tenta também pelo filtro antigo, caso o Checkout já não exista mais como registro ativo
      const buscaPagamento = await asaasFetch(`/payments?checkoutSession=${pedido.mpPaymentId}`);
      const pagamentoReal = (buscaPagamento.ok && buscaPagamento.data.data && buscaPagamento.data.data[0]) || null;
      if (pagamentoReal && ['CONFIRMED', 'RECEIVED'].includes(pagamentoReal.status)) {
        const proto = req.get('x-forwarded-proto') || 'https';
        await processarPagamentoAprovado(pedido, pedido.mpPaymentId, `${proto}://${req.get('host')}`);
        return res.json({ ok: true, atualizado: true, novoStatus: 'pago' });
      }
      return res.json({ ok: true, atualizado: false, statusMercadoPago: pagamentoReal?.status || consultaCheckout.data?.status || 'sem pagamento ainda', statusAtual: pedido.status });
    }

    if (!MP_PLATFORM_TOKEN) return res.status(500).json({ error: 'Mercado Pago não configurado no servidor.' });
    const payResp = await fetch(`${MP_API}/v1/payments/${pedido.mpPaymentId}`, { headers: { 'Authorization': `Bearer ${MP_PLATFORM_TOKEN}` } });
    const payment = await payResp.json();
    if (!payResp.ok) return res.status(400).json({ error: 'Erro ao consultar o pagamento no Mercado Pago.' });

    if (['refunded','charged_back'].includes(payment.status) && pedido.status === 'pago') {
      marcarPedidoComoReembolsado(pedido, ev);
      persistPedidos(); persistEventos();
      return res.json({ ok: true, atualizado: true, novoStatus: 'reembolsado' });
    }
    if (payment.status === 'approved' && pedido.status !== 'pago') {
      const proto = req.get('x-forwarded-proto') || 'https';
      await processarPagamentoAprovado(pedido, payment.id, `${proto}://${req.get('host')}`);
      return res.json({ ok: true, atualizado: true, novoStatus: 'pago' });
    }
    res.json({ ok: true, atualizado: false, statusMercadoPago: payment.status, statusAtual: pedido.status });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/eventos/:id/relatorio', auth, (req, res) => {
  const ev = eventoVisivelPara(req.params.id, req.user);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const todosPedidosPagos = PEDIDOS.filter(p => p.eventoId === ev.id && p.status === 'pago');

  // ── Filtro de período (Geral / Últimos 30 dias / Hoje / Ontem / Personalizado) — agora vale pra TUDO:
  // números-resumo, vendas por período, gráfico diário, tendência e visualizações.
  const periodo = req.query.periodo || 'geral';
  const agora = new Date();
  // Dias sempre no fuso de Brasília (UTC-3) — o servidor roda em UTC, então sem isso "Hoje" virava
  // às 21h e "Ontem" pegava o intervalo errado.
  const chaveDiaBR = (d) => new Date(d.getTime() - 3 * 3600 * 1000).toISOString().slice(0, 10);
  const inicioDiaBR = (chave) => new Date(chave + 'T00:00:00-03:00');
  const somaDias = (chave, n) => new Date(new Date(chave + 'T12:00:00Z').getTime() + n * 86400000).toISOString().slice(0, 10);
  const hojeChave = chaveDiaBR(agora);
  let inicioFiltro = null, fimFiltro = null; // fim é EXCLUSIVO
  if (periodo === '30dias') { inicioFiltro = inicioDiaBR(somaDias(hojeChave, -29)); }
  else if (periodo === 'hoje') { inicioFiltro = inicioDiaBR(hojeChave); }
  else if (periodo === 'ontem') { inicioFiltro = inicioDiaBR(somaDias(hojeChave, -1)); fimFiltro = inicioDiaBR(hojeChave); }
  else if (periodo === 'personalizado') {
    const okData = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
    if (okData(req.query.dataInicio)) inicioFiltro = inicioDiaBR(req.query.dataInicio);
    if (okData(req.query.dataFim)) fimFiltro = inicioDiaBR(somaDias(req.query.dataFim, 1));
  }
  const pedidos = todosPedidosPagos.filter(p => {
    const dataP = new Date(p.pagoEm || p.createdAt);
    if (inicioFiltro && dataP < inicioFiltro) return false;
    if (fimFiltro && dataP >= fimFiltro) return false;
    return true;
  });
  // Primeiro/último dia do período (chaves YYYY-MM-DD) — usados pra preencher dias sem venda no gráfico
  const primeiroDiaVenda = todosPedidosPagos.map(p => chaveDiaBR(new Date(p.pagoEm || p.createdAt))).sort()[0] || hojeChave;
  const diaIni = inicioFiltro ? chaveDiaBR(inicioFiltro) : primeiroDiaVenda;
  const diaFimExclusivo = fimFiltro ? chaveDiaBR(fimFiltro) : somaDias(hojeChave, 1);
  const diasNoPeriodo = Math.max(1, Math.round((inicioDiaBR(diaFimExclusivo) - inicioDiaBR(diaIni)) / 86400000));

  // Usamos valorIngressos (não total) — é o valor líquido que o produtor recebe, sem a taxa
  // administrativa que é cobrada à parte do comprador e fica com a plataforma.
  const totalReceita = pedidos.reduce((s,p) => s + (p.valorIngressos !== undefined ? p.valorIngressos : p.total), 0);
  const totalIngressos = pedidos.reduce((s,p) => s + (p.tickets||[]).length, 0);
  // Bug corrigido: antes, a quantidade vinha de "lote.vendidos" (contagem acumulada DESDE SEMPRE,
  // nunca filtrada), enquanto a receita já vinha corretamente filtrada pelo período escolhido —
  // por isso o valor batia mas a quantidade não, exceto quando o filtro era "Geral". Agora as duas
  // vêm da MESMA fonte (os pedidos já filtrados pelo período).
  const porLote = {};
  ev.lotes.forEach(l => { porLote[l.nome] = { vendidos: 0, receita: 0 }; });
  pedidos.forEach(p => (p.itens||[]).forEach(it => {
    const lote = ev.lotes.find(l => l.id === it.loteId);
    if (lote && porLote[lote.nome]) { porLote[lote.nome].receita += (it.precoUnit || 0) * (it.qtd || 0); porLote[lote.nome].vendidos += (it.qtd || 0); }
  }));
  const porPromoter = ev.promoters.map(pr => ({ nome: pr.nome, vendas: pr.vendas || 0, receita: pr.receita || 0 }));
  const porCupom = ev.cupons.map(c => ({ codigo: c.codigo, usos: c.usosAtuais }));
  // Uso de cupons no relatório: cada linha mostra os usos de sempre (contador do cupom) e, do período filtrado,
  // quantos pedidos/ingressos usaram o cupom, quanto de desconto foi dado e a receita desses pedidos.
  // Também lista códigos de cupons que já foram apagados mas ainda aparecem em pedidos antigos.
  const mapaCupons = {};
  const linhaCupom = (codigo) => mapaCupons[codigo] || (mapaCupons[codigo] = { codigo, removido: false, tipo: '', valor: 0, ativo: false, usosMax: 0, usosTotais: 0, lotesNomes: [], pedidos: 0, ingressos: 0, desconto: 0, receita: 0 });
  ev.cupons.forEach(c => {
    const l = linhaCupom(c.codigo);
    l.tipo = c.tipo; l.valor = c.valor; l.ativo = c.ativo !== false; l.usosMax = c.usosMax || 0; l.usosTotais = c.usosAtuais || 0;
    l.lotesNomes = (c.lotesIds || []).map(id => ev.lotes.find(x => x.id === id)?.nome).filter(Boolean);
  });
  pedidos.forEach(p => {
    if (!p.cupomUsado) return;
    const l = linhaCupom(p.cupomUsado);
    if (!ev.cupons.some(c => c.codigo === p.cupomUsado)) { l.removido = true; l.usosTotais = Math.max(l.usosTotais, 0); }
    l.pedidos += 1; l.ingressos += (p.tickets || []).length;
    l.desconto += p.desconto || 0; l.receita += (p.valorIngressos !== undefined ? p.valorIngressos : p.total) || 0;
  });
  const cuponsUso = Object.values(mapaCupons).map(l => ({ ...l, desconto: Math.round(l.desconto * 100) / 100, receita: Math.round(l.receita * 100) / 100 }))
    .sort((a, b) => (b.pedidos - a.pedidos) || (b.usosTotais - a.usosTotais));
  const resumoCupons = {
    totalCupons: ev.cupons.length,
    pedidosComCupom: cuponsUso.reduce((s, l) => s + l.pedidos, 0),
    ingressosComCupom: cuponsUso.reduce((s, l) => s + l.ingressos, 0),
    descontoTotal: Math.round(cuponsUso.reduce((s, l) => s + l.desconto, 0) * 100) / 100,
    usosTotaisHistorico: ev.cupons.reduce((s, c) => s + (c.usosAtuais || 0), 0),
    percentualPedidos: pedidos.length ? Math.round((cuponsUso.reduce((s, l) => s + l.pedidos, 0) / pedidos.length) * 1000) / 10 : 0
  };

  // Ticket médio — por ingresso individual, e por pedido (que pode ter vários ingressos)
  const ticketMedioIngresso = totalIngressos > 0 ? totalReceita / totalIngressos : 0;
  const ticketMedioPedido = pedidos.length > 0 ? totalReceita / pedidos.length : 0;

  // Ingressos vendidos vs limite do evento — aqui conta TUDO (pago + cortesia), já que capacidade
  // é sobre lugares ocupados, não sobre receita.
  const capacidadeMaxima = ev.capacidadeMaxima || 0;
  // Contamos os ingressos de verdade (direto dos pedidos pagos), em vez de confiar no contador
  // "lote.vendidos" — esse contador é atualizado em vários pontos diferentes do sistema (reserva,
  // liberação, recuperação manual, bar) e pode ter ficado dessincronizado da realidade ao longo do
  // tempo. Contar direto dos ingressos gerados é a fonte da verdade mais confiável.
  const totalVendidoGeral = todosPedidosPagos.reduce((s, p) => s + (p.tickets || []).length, 0);
  const capacidade = { vendidos: totalVendidoGeral, limite: capacidadeMaxima, percentual: capacidadeMaxima > 0 ? Math.round((totalVendidoGeral / capacidadeMaxima) * 1000) / 10 : null };
  // Só ingressos PAGOS (sem cortesia) — usado na tendência/média de VENDAS especificamente, pra não
  // inflar a média com ingressos que não geraram receita nenhuma.
  const totalVendidoPago = todosPedidosPagos.reduce((s, p) => s + (p.itens || []).filter(it => !ev.lotes.find(l => l.id === it.loteId)?.cortesia).reduce((s2, it) => s2 + (it.qtd || 0), 0), 0);

  // Online vs física vs cortesia — hoje a Lota só vende online, então "física" fica sempre 0%
  // (mantido aqui já preparado pra quando/se um dia existir venda presencial).
  let ingressosCortesia = 0, ingressosPagos = 0;
  pedidos.forEach(p => (p.itens || []).forEach(it => {
    const lote = ev.lotes.find(l => l.id === it.loteId);
    if (lote?.cortesia) ingressosCortesia += it.qtd; else ingressosPagos += it.qtd;
  }));
  const totalParaPercentual = ingressosCortesia + ingressosPagos;
  const origemVendas = {
    online: totalParaPercentual > 0 ? Math.round((ingressosPagos / totalParaPercentual) * 1000) / 10 : 0,
    fisica: 0,
    cortesia: totalParaPercentual > 0 ? Math.round((ingressosCortesia / totalParaPercentual) * 1000) / 10 : 0
  };

  // Por tipo de ingresso — categoriza pelo nome do lote (não temos um campo estruturado de tipo,
  // então usamos palavras-chave comuns; o que não bater com nenhuma vai pra "Outro").
  const categorias = [
    { chave: 'meia', termos: ['meia'] }, { chave: 'inteira', termos: ['inteira', 'inteiro'] },
    { chave: 'solidaria', termos: ['solidári', 'solidari'] }, { chave: 'duplo', termos: ['duplo', 'dupla'] },
    { chave: 'quadruplo', termos: ['quádruplo', 'quadruplo', 'quadrupla'] }
  ];
  const porTipoMap = {};
  pedidos.forEach(p => (p.itens || []).forEach(it => {
    const lote = ev.lotes.find(l => l.id === it.loteId);
    const nomeL = (lote?.nome || '').toLowerCase();
    const cat = categorias.find(c => c.termos.some(t => nomeL.includes(t)));
    const chave = cat ? cat.chave : 'outro';
    porTipoMap[chave] = (porTipoMap[chave] || 0) + it.qtd;
  }));
  const totalTipo = Object.values(porTipoMap).reduce((s, v) => s + v, 0);
  const porTipoIngresso = Object.entries(porTipoMap).map(([tipo, qtd]) => ({ tipo, qtd, percentual: totalTipo > 0 ? Math.round((qtd / totalTipo) * 1000) / 10 : 0 })).sort((a, b) => b.qtd - a.qtd);

  // ── Vendas por período e vendas por dia — AGORA seguem o filtro escolhido (usam `pedidos`, já filtrado).
  const inicioHoje = inicioDiaBR(hojeChave);
  const limite7dias = inicioDiaBR(somaDias(hojeChave, -6)).getTime();
  const limite30dias = inicioDiaBR(somaDias(hojeChave, -29)).getTime();
  const valorPedido = (p) => (p.valorIngressos !== undefined ? p.valorIngressos : p.total);
  const janela = (limiteMs) => pedidos.reduce((acc, p) => {
    const dataPedido = new Date(p.pagoEm || p.createdAt).getTime();
    if (dataPedido >= limiteMs) { acc.ingressos += (p.tickets || []).length; acc.receita += valorPedido(p); }
    return acc;
  }, { ingressos: 0, receita: 0 });
  const vendasPorPeriodo = { hoje: janela(inicioHoje.getTime()), ultimos7dias: janela(limite7dias), ultimos30dias: janela(limite30dias) };

  const porDiaMap = {};
  pedidos.forEach(p => {
    const d = chaveDiaBR(new Date(p.pagoEm || p.createdAt));
    if (!porDiaMap[d]) porDiaMap[d] = { qtd: 0, receita: 0 };
    porDiaMap[d].qtd += (p.tickets || []).length; porDiaMap[d].receita += valorPedido(p);
  });
  const NOMES_DIA_SEMANA = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
  const diasOrdenados = Object.keys(porDiaMap).sort();
  // Preenche os dias SEM venda dentro do período (limitado a 400 dias) — gráfico contínuo e o período inteiro visível
  const diasGrafico = [];
  if (pedidos.length || inicioFiltro) {
    for (let i = 0, d = diaIni; i < Math.min(diasNoPeriodo, 400); i++, d = somaDias(d, 1)) diasGrafico.push(d);
  }
  let acumulado = 0;
  const porDia = (diasGrafico.length ? diasGrafico : diasOrdenados).map(dia => {
    const x = porDiaMap[dia] || { qtd: 0, receita: 0 };
    acumulado += x.receita;
    return { dia, diaSemana: NOMES_DIA_SEMANA[new Date(dia + 'T12:00:00Z').getUTCDay()], qtd: x.qtd, receita: Math.round(x.receita * 100) / 100, receitaAcumulada: Math.round(acumulado * 100) / 100 };
  });
  const melhorDia = diasOrdenados.reduce((m, d) => (!m || porDiaMap[d].qtd > porDiaMap[m].qtd) ? d : m, null);
  const resumoPeriodo = {
    ingressos: totalIngressos, receita: Math.round(totalReceita * 100) / 100, dias: diasNoPeriodo,
    diasComVenda: diasOrdenados.length,
    mediaIngressosPorDia: Math.round((totalIngressos / diasNoPeriodo) * 10) / 10,
    mediaReceitaPorDia: Math.round((totalReceita / diasNoPeriodo) * 100) / 100,
    melhorDia: melhorDia ? { dia: melhorDia, qtd: porDiaMap[melhorDia].qtd } : null,
    de: diaIni, ate: somaDias(diaFimExclusivo, -1)
  };

  const porDiaSemanaMap = { dom: 0, seg: 0, ter: 0, qua: 0, qui: 0, sex: 0, sáb: 0 };
  pedidos.forEach(p => {
    const dataP = new Date(chaveDiaBR(new Date(p.pagoEm || p.createdAt)) + 'T12:00:00Z');
    porDiaSemanaMap[NOMES_DIA_SEMANA[dataP.getUTCDay()]] += (p.tickets || []).length;
  });
  const totalPorDiaSemana = Object.values(porDiaSemanaMap).reduce((s, v) => s + v, 0);
  const porDiaSemana = ['seg','ter','qua','qui','sex','sáb','dom'].map(dia => ({ dia, qtd: porDiaSemanaMap[dia], percentual: totalPorDiaSemana > 0 ? Math.round((porDiaSemanaMap[dia] / totalPorDiaSemana) * 1000) / 10 : 0 }));

  // Tendência simples — projeção linear baseada na média diária de VENDAS PAGAS (sem contar
  // cortesias, senão a média fica inflada com ingressos que não geraram receita) até agora, e nos
  // dias que faltam pro evento. NÃO é um modelo preditivo sofisticado (não considera sazonalidade,
  // picos de divulgação, etc), é só uma estimativa direta: "se continuar vendendo nesse ritmo".
  let tendencia = null;
  if (ev.dataEvento && (periodo !== 'geral' || diasOrdenados.length >= 2)) {
    const dataEventoObj = new Date(ev.dataEvento + 'T23:59:59');
    const diasRestantes = Math.max(0, Math.ceil((dataEventoObj - agora) / (24 * 60 * 60 * 1000)));
    // Ritmo médio = só ingressos PAGOS dentro do período escolhido ÷ dias do período.
    const vendidoPagoPeriodo = pedidos.reduce((s, p) => s + (p.itens || []).filter(it => !ev.lotes.find(l => l.id === it.loteId)?.cortesia).reduce((s2, it) => s2 + (it.qtd || 0), 0), 0);
    const diasBase = periodo === 'geral' ? Math.max(1, Math.ceil((agora - new Date(diasOrdenados[0] + 'T00:00:00-03:00')) / 86400000)) : diasNoPeriodo;
    const mediaIngressosDia = vendidoPagoPeriodo / diasBase;
    const projecaoIngressos = Math.round(totalVendidoGeral + mediaIngressosDia * diasRestantes);
    tendencia = {
      mediaIngressosPorDia: Math.round(mediaIngressosDia * 10) / 10, diasRestantes, diasBase,
      projecaoIngressosNoEvento: capacidadeMaxima > 0 ? Math.min(projecaoIngressos, capacidadeMaxima) : projecaoIngressos,
      atingeCapacidade: capacidadeMaxima > 0 && projecaoIngressos >= capacidadeMaxima
    };
  }

  // Visualizações da página e taxa de conversão (visualização → pedido pago) — não temos rastreio
  // de visitante único, então essa taxa é sobre o total de visualizações, não pessoas distintas.
  const visualizacoesTotal = ev.visualizacoes || 0;
  let visualizacoes = visualizacoesTotal, visualizacoesParcial = false;
  if (periodo !== 'geral') {
    // Soma só os dias do período. Antes do registro diário existir (visualizacoesDesde) só havia o total,
    // então se o período começa antes disso o número é parcial — avisamos na tela.
    const porDiaViews = ev.visualizacoesPorDia || {};
    visualizacoes = 0;
    for (const [d, n] of Object.entries(porDiaViews)) { if (d >= diaIni && d < diaFimExclusivo) visualizacoes += n; }
    visualizacoesParcial = !ev.visualizacoesDesde || ev.visualizacoesDesde > diaIni;
  }
  // Conversão do período: visualizações ÷ ingressos vendidos NO período (pagos + cortesia)
  const ingressosBaseConversao = periodo === 'geral' ? totalVendidoGeral : totalIngressos;
  const taxaConversao = ingressosBaseConversao > 0 && visualizacoes > 0 ? Math.round((visualizacoes / ingressosBaseConversao) * 10) / 10 : null;

  res.json({
    periodo, totalReceita, totalIngressos, totalPedidos: pedidos.length, porLote, porDia, porPromoter, porCupom, cuponsUso, resumoCupons, vendasPorPeriodo,
    ticketMedioIngresso: Math.round(ticketMedioIngresso * 100) / 100, ticketMedioPedido: Math.round(ticketMedioPedido * 100) / 100,
    capacidade, origemVendas, porTipoIngresso, tendencia,
    visualizacoes, visualizacoesTotal, visualizacoesParcial, taxaConversao, porDiaSemana, resumoPeriodo
  });
});

app.get('/api/eventos/:id/participantes.csv', auth, (req, res) => {
  const ev = eventoVisivelPara(req.params.id, req.user);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const pedidos = PEDIDOS.filter(p => p.eventoId === ev.id && p.status === 'pago');
  const linhas = [['Nome','E-mail','Telefone','Lote','Código Ingresso','Usado','Data da Compra']];
  pedidos.forEach(p => (p.tickets||[]).forEach(t => {
    linhas.push([p.comprador?.nome||'', p.comprador?.email||'', p.comprador?.telefone||'', t.loteNome||'', t.codigo, t.usado?'Sim':'Não', new Date(p.createdAt).toLocaleString('pt-BR')]);
  }));
  const csv = linhas.map(r => r.map(v => '"'+String(v).replace(/"/g,'""')+'"').join(';')).join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="participantes-${ev.slug}.csv"`);
  res.send('\uFEFF' + csv);
});

app.get('/api/eventos/:id/bordero.csv', auth, (req, res) => {
  const ev = eventoVisivelPara(req.params.id, req.user);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const pedidos = PEDIDOS.filter(p => p.eventoId === ev.id && p.status === 'pago');
  const linhas = [
    ['BORDERÔ DE VENDAS — ' + ev.nome],
    ['Data de emissão', new Date().toLocaleString('pt-BR')],
    [''],
    ['Pedido','Comprador','E-mail','Itens','Valor Recebido (R$)','Status','Data']
  ];
  let totalRecebido = 0;
  pedidos.forEach(p => {
    const liquido = p.valorIngressos !== undefined ? p.valorIngressos : (p.total - (p.taxaAdministrativa || 0));
    totalRecebido += liquido;
    linhas.push([p.id.slice(0,8), p.comprador?.nome||'', p.comprador?.email||'', (p.tickets||[]).length, liquido.toFixed(2).replace('.',','), p.status, new Date(p.createdAt).toLocaleDateString('pt-BR')]);
  });
  linhas.push(['']);
  linhas.push(['TOTAL', '', '', '', totalRecebido.toFixed(2).replace('.',','), '', '']);
  const csv = linhas.map(r => r.map(v => '"'+String(v).replace(/"/g,'""')+'"').join(';')).join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="bordero-${ev.slug}.csv"`);
  res.send('\uFEFF' + csv);
});

app.get('/api/eventos/:id/bordero.pdf', auth, async (req, res) => {
  const ev = eventoVisivelPara(req.params.id, req.user);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const pedidos = PEDIDOS.filter(p => p.eventoId === ev.id && p.status === 'pago');
  try {
    const pdfBuffer = await gerarPdfBordero(ev, pedidos);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="bordero-${ev.slug}.pdf"`);
    res.send(pdfBuffer);
  } catch (e) { res.status(500).json({ error: 'Erro ao gerar o borderô em PDF.' }); }
});

async function gerarPdfBordero(ev, pedidos) {
  const doc = new PDFDocument({ size: 'A4', margin: 0 });
  const chunks = [];
  doc.on('data', c => chunks.push(c));
  const done = new Promise((resolve, reject) => { doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });

  const PAGE_W = doc.page.width;
  const MARGIN = 40;
  const CONTENT_W = PAGE_W - MARGIN * 2;
  const LARANJA = '#C47B14';
  const ESCURO = '#18160F';
  const CINZA = '#555555';
  const CINZA_CLARO = '#8A8378';
  const BORDA = '#E4DDD1';
  const VERDE = '#16A34A';

  doc.rect(0, 0, PAGE_W, 80).fill(ESCURO);
  try {
    const logoPath = path.join(PUBLIC_DIR, 'logo.png');
    if (fs.existsSync(logoPath)) doc.image(logoPath, MARGIN, 14, { height: 36 });
  } catch (e) { console.error('Erro ao carregar logo no PDF:', e.message); }
  doc.fillColor('#FFFFFF').fontSize(19).font('Helvetica-Bold').text('LOTA', MARGIN + 44, 24);
  doc.fontSize(11).font('Helvetica').text('Borderô de Vendas', MARGIN + 44, 50);

  let y = 100;
  doc.fillColor(ESCURO).fontSize(17).font('Helvetica-Bold').text(ev.nome, MARGIN, y, { width: CONTENT_W });
  y = doc.y + 8;
  const dataStr = ev.dataEvento ? parseDataLocal(ev.dataEvento).toLocaleDateString('pt-BR', { day: '2-digit', month: 'long', year: 'numeric' }) : '';
  doc.fillColor(CINZA).fontSize(10).font('Helvetica').text(`Local: ${ev.local || '—'}${ev.cidade ? ' — ' + ev.cidade : ''}`, MARGIN, y);
  y = doc.y + 3;
  doc.text(`Data do evento: ${dataStr}${ev.horaEvento ? ' às ' + ev.horaEvento : ''}`, MARGIN, y);
  y = doc.y + 3;
  doc.fillColor(CINZA_CLARO).fontSize(9).text(`Emitido em: ${new Date().toLocaleString('pt-BR')}`, MARGIN, y);
  y = doc.y + 18;

  doc.moveTo(MARGIN, y).lineTo(PAGE_W - MARGIN, y).lineWidth(1).strokeColor(BORDA).stroke();
  y += 20;

  doc.fillColor(ESCURO).fontSize(12).font('Helvetica-Bold').text('Resumo por Lote', MARGIN, y);
  y = doc.y + 12;

  const porLote = {};
  pedidos.forEach(p => (p.itens || []).forEach(it => {
    if (!porLote[it.loteNome]) porLote[it.loteNome] = { qtd: 0, precoUnit: it.precoUnit, valorTotal: 0 };
    porLote[it.loteNome].qtd += it.qtd;
    porLote[it.loteNome].valorTotal += it.precoUnit * it.qtd;
  }));

  const colX = [MARGIN, MARGIN + 220, MARGIN + 320, MARGIN + 420];
  doc.fontSize(9).font('Helvetica-Bold').fillColor(CINZA_CLARO);
  doc.text('LOTE', colX[0], y);
  doc.text('QTD. VENDIDA', colX[1], y);
  doc.text('PREÇO UNIT.', colX[2], y);
  doc.text('VALOR TOTAL', colX[3], y);
  y += 16;
  doc.moveTo(MARGIN, y).lineTo(PAGE_W - MARGIN, y).lineWidth(0.75).strokeColor(BORDA).stroke();
  y += 8;

  let totalBrutoIngressos = 0, totalQtd = 0;
  Object.entries(porLote).forEach(([nome, d]) => {
    doc.fontSize(10).font('Helvetica').fillColor(ESCURO);
    doc.text(nome, colX[0], y, { width: 210 });
    doc.text(String(d.qtd), colX[1], y);
    doc.text('R$ ' + d.precoUnit.toFixed(2).replace('.', ','), colX[2], y);
    doc.text('R$ ' + d.valorTotal.toFixed(2).replace('.', ','), colX[3], y);
    totalBrutoIngressos += d.valorTotal; totalQtd += d.qtd;
    y += 20;
  });
  y += 4;
  doc.moveTo(MARGIN, y).lineTo(PAGE_W - MARGIN, y).lineWidth(1).strokeColor(BORDA).stroke();
  y += 10;
  doc.fontSize(10).font('Helvetica-Bold').fillColor(ESCURO);
  doc.text('Total Bruto', colX[0], y);
  doc.text(String(totalQtd), colX[1], y);
  doc.text('', colX[2], y);
  doc.text('R$ ' + totalBrutoIngressos.toFixed(2).replace('.', ','), colX[3], y);
  y += 34;

  doc.moveTo(MARGIN, y).lineTo(PAGE_W - MARGIN, y).lineWidth(1).strokeColor(BORDA).stroke();
  y += 20;
  doc.fillColor(ESCURO).fontSize(12).font('Helvetica-Bold').text('Resumo Financeiro', MARGIN, y);
  y = doc.y + 14;

  const totalDesconto = pedidos.reduce((s, p) => s + (p.desconto || 0), 0);
  const totalLiquido = pedidos.reduce((s, p) => s + (p.valorIngressos !== undefined ? p.valorIngressos : p.total), 0);

  const linhaFinanceira = (label, valor, opts = {}) => {
    doc.fontSize(10.5).font(opts.bold ? 'Helvetica-Bold' : 'Helvetica').fillColor(opts.cor || ESCURO);
    doc.text(label, MARGIN, y, { continued: false, width: 320 });
    doc.text((opts.negativo ? '- ' : '') + 'R$ ' + Math.abs(valor).toFixed(2).replace('.', ','), MARGIN + 320, y, { width: CONTENT_W - 320, align: 'right' });
    y += 20;
  };

  linhaFinanceira('Valor total vendido em ingressos', totalBrutoIngressos);
  if (totalDesconto > 0) linhaFinanceira('Descontos aplicados (cupons)', totalDesconto, { negativo: true, cor: CINZA });
  y += 8;
  doc.moveTo(MARGIN, y).lineTo(PAGE_W - MARGIN, y).lineWidth(1).strokeColor(LARANJA).stroke();
  y += 14;
  linhaFinanceira('Valor recebido', totalLiquido, { bold: true, cor: VERDE });

  doc.end();
  return done;
}

// ── CHECK-IN ──
// ════════════════════════════════════════════════════════
// SISTEMA DE BAR (comanda cashless usando o QR Code do próprio ingresso)
// ════════════════════════════════════════════════════════
function calcularContaBar(eventoId, codigo) {
  const registros = CONSUMOS_BAR.filter(c => c.eventoId === eventoId && c.ticketCodigo === codigo);
  const saldoCashless = registros.reduce((s, c) => {
    // Recargas feitas online (PIX) começam como "pendente" até o pagamento confirmar — só contam
    // pro saldo depois de confirmadas. Recargas feitas na hora pelo staff (dinheiro/cartão físico)
    // não têm esse campo, então já contam de cara.
    if (c.tipo === 'recarga' && c.status !== 'pendente') return s + c.valor;
    if (c.tipo === 'consumo' && c.modo === 'pre-pago') return s - c.valor;
    if (c.tipo === 'estorno') return s + c.valor;
    return s;
  }, 0);
  const contaAbertaPosPago = registros.filter(c => c.tipo === 'consumo' && c.modo === 'pos-pago' && c.status === 'em_aberto').reduce((s, c) => s + c.valor, 0);
  return { saldoCashless: Math.round(saldoCashless * 100) / 100, contaAbertaPosPago: Math.round(contaAbertaPosPago * 100) / 100, historico: registros.slice().reverse() };
}
function encontrarTicketPorCodigo(eventoId, codigo) {
  const pedidos = PEDIDOS.filter(p => p.eventoId === eventoId);
  for (const p of pedidos) { const t = (p.tickets || []).find(tk => tk.codigo === sanitize(codigo, 40)); if (t) return { ticket: t, pedido: p }; }
  return null;
}

app.get('/api/eventos/:id/bar-config', auth, (req, res) => {
  const ev = eventoVisivelPara(req.params.id, req.user);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  res.json({ barConfig: ev.barConfig || { ativo: false, modo: 'ambos', produtos: [] } });
});
app.patch('/api/eventos/:id/bar-config', auth, (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const { ativo, modo, produtos } = req.body;
  if (!ev.barConfig) ev.barConfig = { ativo: false, modo: 'ambos', produtos: [] };
  if (ativo !== undefined) ev.barConfig.ativo = !!ativo;
  if (modo !== undefined && ['pre-pago', 'pos-pago', 'ambos'].includes(modo)) ev.barConfig.modo = modo;
  if (Array.isArray(produtos)) {
    ev.barConfig.produtos = produtos.map(p => ({
      id: p.id || uuidv4(), nome: sanitize(p.nome || 'Item', 60),
      preco: Math.max(0, parseFloat(p.preco) || 0), categoria: sanitize(p.categoria || 'Bebidas', 40),
      ativo: p.ativo !== false
    }));
  }
  persistEventos();
  res.json({ ok: true, barConfig: ev.barConfig });
});

// Consulta uma comanda pelo código do ingresso (QR Code) — quem opera precisa ser dono do evento
// ou colaborador dele.
app.get('/api/bar/:eventoId/ticket/:codigo', auth, (req, res) => {
  const ev = eventoVisivelPara(req.params.eventoId, req.user);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const encontrado = encontrarTicketPorCodigo(req.params.eventoId, req.params.codigo);
  if (!encontrado) return res.status(404).json({ error: 'Ingresso não encontrado neste evento.' });
  const { ticket, pedido } = encontrado;
  if (ticket.cancelado) return res.status(400).json({ error: 'Este ingresso foi cancelado.' });
  const conta = calcularContaBar(req.params.eventoId, ticket.codigo);
  res.json({
    titular: ticket.titularNome || pedido.comprador?.nome, codigo: ticket.codigo,
    loteNome: ticket.loteNome, ...conta
  });
});

app.post('/api/bar/:eventoId/ticket/:codigo/recarga', auth, (req, res) => {
  const ev = eventoVisivelPara(req.params.eventoId, req.user);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const encontrado = encontrarTicketPorCodigo(req.params.eventoId, req.params.codigo);
  if (!encontrado) return res.status(404).json({ error: 'Ingresso não encontrado.' });
  const valor = Math.round((parseFloat(req.body.valor) || 0) * 100) / 100;
  if (valor <= 0) return res.status(400).json({ error: 'Informe um valor válido.' });
  const formaPagamento = sanitize(req.body.formaPagamento || 'dinheiro', 20);
  CONSUMOS_BAR.push({
    id: uuidv4(), eventoId: req.params.eventoId, ticketCodigo: encontrado.ticket.codigo,
    tipo: 'recarga', valor, formaPagamento, operadorNome: req.user.nome,
    createdAt: new Date().toISOString()
  });
  persistConsumosBar();
  res.json({ ok: true, ...calcularContaBar(req.params.eventoId, encontrado.ticket.codigo) });
});

app.post('/api/bar/:eventoId/ticket/:codigo/consumo', auth, (req, res) => {
  const ev = eventoVisivelPara(req.params.eventoId, req.user);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const encontrado = encontrarTicketPorCodigo(req.params.eventoId, req.params.codigo);
  if (!encontrado) return res.status(404).json({ error: 'Ingresso não encontrado.' });
  const { itens, modo } = req.body;
  if (!Array.isArray(itens) || !itens.length) return res.status(400).json({ error: 'Selecione ao menos um item.' });
  if (!['pre-pago', 'pos-pago'].includes(modo)) return res.status(400).json({ error: 'Modo inválido.' });
  const barConfig = ev.barConfig || { produtos: [] };
  const itensDetalhados = [];
  let total = 0;
  for (const it of itens) {
    const produto = barConfig.produtos.find(p => p.id === it.produtoId);
    if (!produto) return res.status(400).json({ error: 'Produto não encontrado no cardápio.' });
    const qtd = Math.max(1, parseInt(it.qtd) || 1);
    itensDetalhados.push({ produtoId: produto.id, nome: produto.nome, qtd, precoUnit: produto.preco });
    total += produto.preco * qtd;
  }
  total = Math.round(total * 100) / 100;
  if (modo === 'pre-pago') {
    const { saldoCashless } = calcularContaBar(req.params.eventoId, encontrado.ticket.codigo);
    if (total > saldoCashless) return res.status(400).json({ error: `Saldo insuficiente. Saldo atual: R$ ${saldoCashless.toFixed(2)}.` });
  }
  CONSUMOS_BAR.push({
    id: uuidv4(), eventoId: req.params.eventoId, ticketCodigo: encontrado.ticket.codigo,
    tipo: 'consumo', itens: itensDetalhados, valor: total, modo,
    status: modo === 'pre-pago' ? 'pago' : 'em_aberto',
    operadorNome: req.user.nome, createdAt: new Date().toISOString()
  });
  persistConsumosBar();
  res.json({ ok: true, ...calcularContaBar(req.params.eventoId, encontrado.ticket.codigo) });
});

// Fecha a conta em aberto (pós-pago) — o pagamento em si (dinheiro/cartão/PIX na maquininha) é
// feito fora do sistema, aqui só registramos que foi quitado, pra sair da lista de contas abertas.
app.post('/api/bar/:eventoId/ticket/:codigo/fechar-conta', auth, (req, res) => {
  const ev = eventoVisivelPara(req.params.eventoId, req.user);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const registrosAbertos = CONSUMOS_BAR.filter(c => c.eventoId === req.params.eventoId && c.ticketCodigo === req.params.codigo && c.tipo === 'consumo' && c.modo === 'pos-pago' && c.status === 'em_aberto');
  if (!registrosAbertos.length) return res.status(400).json({ error: 'Não há conta em aberto pra esse ingresso.' });
  const formaPagamento = sanitize(req.body.formaPagamento || 'dinheiro', 20);
  registrosAbertos.forEach(c => { c.status = 'pago'; c.formaPagamentoFechamento = formaPagamento; c.fechadoEm = new Date().toISOString(); });
  persistConsumosBar();
  res.json({ ok: true, ...calcularContaBar(req.params.eventoId, req.params.codigo) });
});

app.get('/api/eventos/:id/bar-relatorio', auth, (req, res) => {
  const ev = eventoVisivelPara(req.params.id, req.user);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const registros = CONSUMOS_BAR.filter(c => c.eventoId === req.params.id);
  const consumos = registros.filter(c => c.tipo === 'consumo');
  const recargas = registros.filter(c => c.tipo === 'recarga');
  const totalVendidoBar = consumos.reduce((s, c) => s + c.valor, 0);
  const totalRecarregado = recargas.reduce((s, c) => s + c.valor, 0);
  const totalEmAberto = consumos.filter(c => c.status === 'em_aberto').reduce((s, c) => s + c.valor, 0);
  const porProdutoMap = {};
  consumos.forEach(c => (c.itens || []).forEach(it => {
    if (!porProdutoMap[it.nome]) porProdutoMap[it.nome] = { qtd: 0, valor: 0 };
    porProdutoMap[it.nome].qtd += it.qtd;
    porProdutoMap[it.nome].valor += it.precoUnit * it.qtd;
  }));
  const porProduto = Object.entries(porProdutoMap).map(([nome, d]) => ({ nome, ...d })).sort((a, b) => b.valor - a.valor);
  // Por operador — quem processou quanto, útil pra conferência de caixa ao final do turno
  const porOperadorMap = {};
  registros.forEach(c => {
    const nome = c.operadorNome || 'Desconhecido';
    if (!porOperadorMap[nome]) porOperadorMap[nome] = { consumos: 0, valorConsumos: 0, recargas: 0, valorRecargas: 0 };
    if (c.tipo === 'consumo') { porOperadorMap[nome].consumos++; porOperadorMap[nome].valorConsumos += c.valor; }
    if (c.tipo === 'recarga' && c.status !== 'pendente') { porOperadorMap[nome].recargas++; porOperadorMap[nome].valorRecargas += c.valor; }
  });
  const porOperador = Object.entries(porOperadorMap).map(([nome, d]) => ({
    nome, consumos: d.consumos, valorConsumos: Math.round(d.valorConsumos * 100) / 100,
    recargas: d.recargas, valorRecargas: Math.round(d.valorRecargas * 100) / 100,
    totalMovimentado: Math.round((d.valorConsumos + d.valorRecargas) * 100) / 100
  })).sort((a, b) => b.totalMovimentado - a.totalMovimentado);
  res.json({ totalVendidoBar: Math.round(totalVendidoBar * 100) / 100, totalRecarregado: Math.round(totalRecarregado * 100) / 100, totalEmAberto: Math.round(totalEmAberto * 100) / 100, totalConsumos: consumos.length, porProduto, porOperador });
});

// ── Recarga online (PIX) — o próprio comprador carrega saldo antes do evento, direto de "Meus
// Ingressos". Usa o mesmo provedor de pagamento configurado na plataforma (Mercado Pago ou Asaas).
app.post('/api/public/bar/:eventoId/ticket/:codigo/recarga-pix', auth, async (req, res) => {
  const ev = EVENTOS.find(e => e.id === req.params.eventoId);
  if (!ev || !ev.barConfig?.ativo) return res.status(400).json({ error: 'Sistema de bar não está ativo pra esse evento.' });
  const encontrado = encontrarTicketPorCodigo(req.params.eventoId, req.params.codigo);
  if (!encontrado) return res.status(404).json({ error: 'Ingresso não encontrado.' });
  const { ticket, pedido } = encontrado;
  // Confirma que quem está pedindo a recarga é o próprio titular do ingresso
  const emailTitular = (ticket.titularEmail || pedido.comprador?.email || '').toLowerCase();
  if (emailTitular !== req.user.email.toLowerCase()) return res.status(403).json({ error: 'Esse ingresso não pertence à sua conta.' });

  const valor = Math.round((parseFloat(req.body.valor) || 0) * 100) / 100;
  if (valor < 5) return res.status(400).json({ error: 'Valor mínimo de recarga: R$ 5,00.' });

  const recargaId = uuidv4();
  const proto = req.get('x-forwarded-proto') || 'https';
  const baseUrl = `${proto}://${req.get('host')}`;
  const descricao = `Recarga de saldo — ${ev.nome}`.slice(0, 100);

  try {
    if (db.provedorPagamento === 'asaas') {
      if (!ASAAS_API_KEY) return res.status(500).json({ error: 'Asaas não configurado no servidor.' });
      const cpfLimpo = (req.user.cpfCnpj || '').replace(/[^\d]/g, '');
      if (!cpfLimpo) return res.status(400).json({ error: 'Cadastre seu CPF no perfil antes de recarregar.' });
      const checkoutBody = {
        billingTypes: ['PIX'], chargeTypes: ['DETACHED'], minutesToExpire: 30,
        externalReference: `recarga:${recargaId}`,
        callback: { successUrl: `${baseUrl}/meus-ingressos.html?recarga=sucesso`, cancelUrl: `${baseUrl}/meus-ingressos.html`, expiredUrl: `${baseUrl}/meus-ingressos.html` },
        items: [{ name: 'Recarga de saldo'.slice(0, 30), description: descricao, quantity: 1, value: valor }],
        customerData: { name: req.user.nome, cpfCnpj: cpfLimpo, email: req.user.email }
      };
      const criacao = await asaasFetch('/checkouts', { method: 'POST', body: JSON.stringify(checkoutBody) });
      if (!criacao.ok) return res.status(400).json({ error: criacao.data.errors?.[0]?.description || 'Erro ao criar recarga no Asaas.' });
      CONSUMOS_BAR.push({ id: recargaId, eventoId: req.params.eventoId, ticketCodigo: ticket.codigo, tipo: 'recarga', valor, formaPagamento: 'pix', status: 'pendente', paymentId: String(criacao.data.id), provedorPagamento: 'asaas', createdAt: new Date().toISOString() });
      persistConsumosBar();
      return res.json({ ok: true, recargaId, invoiceUrl: criacao.data.link });
    } else {
      if (!MP_PLATFORM_TOKEN) return res.status(500).json({ error: 'Mercado Pago não configurado no servidor.' });
      const pixBody = {
        transaction_amount: valor, description: descricao, payment_method_id: 'pix',
        payer: { email: req.user.email, first_name: sanitize(req.user.nome, 50) },
        external_reference: `recarga:${recargaId}`, notification_url: `${baseUrl}/api/mp/webhook?recarga=${recargaId}`
      };
      const pixResp = await fetch(`${MP_API}/v1/payments`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${MP_PLATFORM_TOKEN}`, 'X-Idempotency-Key': uuidv4() }, body: JSON.stringify(pixBody) });
      const pixData = await pixResp.json();
      if (!pixResp.ok) return res.status(400).json({ error: pixData.message || 'Erro ao gerar PIX.' });
      CONSUMOS_BAR.push({ id: recargaId, eventoId: req.params.eventoId, ticketCodigo: ticket.codigo, tipo: 'recarga', valor, formaPagamento: 'pix', status: 'pendente', paymentId: String(pixData.id), provedorPagamento: 'mercadopago', createdAt: new Date().toISOString() });
      persistConsumosBar();
      const td = pixData.point_of_interaction?.transaction_data || {};
      return res.json({ ok: true, recargaId, qrCode: td.qr_code || '', qrCodeBase64: td.qr_code_base64 || '' });
    }
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/public/bar/recarga/:recargaId/status', auth, (req, res) => {
  const recarga = CONSUMOS_BAR.find(c => c.id === req.params.recargaId && c.tipo === 'recarga');
  if (!recarga) return res.status(404).json({ error: 'Recarga não encontrada.' });
  res.json({ status: recarga.status === 'pendente' ? 'pendente' : 'confirmada', valor: recarga.valor });
});

app.post('/api/checkin/validar', auth, rateLimit(60000, 60), (req, res) => {
  const { eventoId, codigo } = req.body;
  const ev = eventoAcessivelParaCheckin(eventoId, req.user);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const pedidos = PEDIDOS.filter(p => p.eventoId === eventoId);
  let ticket = null, pedido = null;
  for (const p of pedidos) { const t = (p.tickets||[]).find(tk => tk.codigo === sanitize(codigo, 40)); if (t) { ticket = t; pedido = p; break; } }
  if (!ticket) return res.status(404).json({ error: 'Ingresso não encontrado.', valido: false });
  const titular = { nome: ticket.titularNome || pedido.comprador?.nome, email: ticket.titularEmail || pedido.comprador?.email };
  if (ticket.cancelado) return res.json({ valido: false, cancelado: true, ticket, comprador: titular });
  if (ticket.usado) return res.json({ valido: false, jaUsado: true, usadoEm: ticket.usadoEm, ticket, comprador: titular });
  ticket.usado = true; ticket.usadoEm = new Date().toISOString();
  persistPedidos();
  res.json({ valido: true, ticket, comprador: titular });
});

// ════════════════════════════════════════════════════════
// COMUNIDADE — perfil público, seguir, feed
// ════════════════════════════════════════════════════════
app.get('/api/organizadores/:slug', (req, res) => {
  const user = db.users.find(u => u.organizadorSlug === req.params.slug);
  if (!user) return res.status(404).json({ error: 'Página não encontrada.' });
  const eventosPublicados = EVENTOS.filter(e => e.organizadorId === user.id && e.status === 'publicado');
  const seguidores = FOLLOWS.filter(f => f.organizadorId === user.id).length;
  // Verifica se o usuário autenticado (se houver) já segue este organizador
  let jaSegue = false;
  const token = (req.headers['authorization'] || '').replace('Bearer ', '').trim();
  if (token) {
    try { const dec = jwt.verify(token, JWT_SECRET); jaSegue = FOLLOWS.some(f => f.userId === dec.id && f.organizadorId === user.id); } catch(e) {}
  }
  res.json({
    organizador: { id: user.id, nome: user.nomePublico || user.nome, slug: user.organizadorSlug, bio: user.bio, avatarUrl: user.avatarUrl, bannerUrl: user.bannerUrl, redesSociais: user.redesSociais || {}, seguidores, jaSegue, verificado: !!user.verificado },
    eventos: eventosPublicados.map(e => ({ id: e.id, slug: e.slug, nome: e.nome, dataEvento: e.dataEvento, cidade: e.cidade, imagemCapa: e.imagemCapa, categoria: e.categoria }))
  });
});

// "Seguir" continua existindo — não é mais usado pra feed/comunidade (removido), só serve pra
// decidir quem recebe e-mail quando esse produtor publica um evento novo (notificarSeguidoresNovoEvento).
app.post('/api/organizadores/:organizadorId/seguir', auth, (req, res) => {
  const organizadorId = req.params.organizadorId;
  if (organizadorId === req.user.id) return res.status(400).json({ error: 'Você não pode seguir a si mesmo.' });
  const existente = FOLLOWS.find(f => f.userId === req.user.id && f.organizadorId === organizadorId);
  if (existente) { FOLLOWS = FOLLOWS.filter(f => f !== existente); persistFollows(); return res.json({ seguindo: false }); }
  FOLLOWS.push({ userId: req.user.id, organizadorId, createdAt: new Date().toISOString() });
  persistFollows();
  res.json({ seguindo: true });
});

// ════════════════════════════════════════════════════════
// MARKETPLACE PÚBLICO
// ════════════════════════════════════════════════════════
// ── FORMULÁRIO DE CONTATO / SUPORTE ──
app.post('/api/public/contato', rateLimit(60000, 5), async (req, res) => {
  const nome = sanitize(req.body.nome || '', 100);
  const email = sanitize(req.body.email || '', 150).toLowerCase();
  const mensagem = sanitize(req.body.mensagem || '', 2000);
  const eventoSlug = sanitize(req.body.eventoSlug || '', 100);
  if (!nome || !email || !mensagem) return res.status(400).json({ error: 'Preencha nome, e-mail e mensagem.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'E-mail inválido.' });
  const msg = { id: uuidv4(), nome, email, mensagem, eventoSlug, respondida: false, createdAt: new Date().toISOString() };
  MENSAGENS.push(msg); persistMensagens();
  if (SUPORTE_EMAIL) {
    enviarEmailGenerico(SUPORTE_EMAIL, `Nova mensagem de contato — ${nome}`,
      `<div style="font-family:Arial,sans-serif;padding:20px"><h3>Nova mensagem pelo formulário de contato</h3><p><strong>Nome:</strong> ${esc(nome)}</p><p><strong>E-mail:</strong> ${esc(email)}</p>${eventoSlug ? `<p><strong>Evento:</strong> ${esc(eventoSlug)}</p>` : ''}<p><strong>Mensagem:</strong><br>${esc(mensagem).replace(/\n/g, '<br>')}</p></div>`
    ).catch(e => console.error('Erro ao notificar suporte sobre nova mensagem:', e.message));
  } else {
    // Se isso aparecer no log, a variável SUPORTE_EMAIL não está configurada no servidor — a
    // mensagem fica salva normalmente (aparece no admin), mas nenhum e-mail é sequer tentado.
    console.error('[Contato] SUPORTE_EMAIL não configurado — e-mail de notificação não foi enviado pra mensagem de', email);
  }
  res.json({ ok: true });
});

app.get('/api/admin/auditoria', auth, adminOnly, (req, res) => {
  res.json({ registros: AUDITORIA.slice(-500).reverse() });
});

// ── VERIFICAÇÃO PÓS-INCIDENTE (vazamento de variáveis de ambiente) ──────────────
// Mostra, num lugar só, tudo que um invasor com acesso às chaves poderia ter mexido: quem é admin, chaves PIX de produtores
// (pra onde o dinheiro vai), adiantamentos recentes, ações sensíveis no log e o estado da configuração de segredos.
// NUNCA devolve o valor de nenhuma variável de ambiente — só se está configurada ou não.
app.get('/api/admin/seguranca/pos-incidente', auth, adminOnly, (req, res) => {
  const mascarar = (v) => { v = String(v || ''); return v.length <= 6 ? v : v.slice(0, 3) + '…' + v.slice(-3); };
  const admins = db.users.filter(u => u.isAdmin).map(u => ({ id: u.id, nome: u.nome, email: u.email, twoFactorAtivo: !!u.twoFactorAtivo, criadoEm: u.createdAt || null, ativo: u.ativo !== false }));
  const produtoresPix = db.users.filter(u => u.pagamentoInfo?.chavePix).map(u => ({
    id: u.id, nome: u.nome, email: u.email, chavePix: u.pagamentoInfo.chavePix, tipoChavePix: u.pagamentoInfo.tipoChavePix || '', titular: u.pagamentoInfo.nomeTitular || '', podeAntecipar: !!u.podeAntecipar
  }));
  const adiantamentos = ADIANTAMENTOS.slice(-40).reverse().map(a => ({
    id: a.id, produtorId: a.produtorId, eventoNome: a.eventoNome, valor: a.valor, chavePix: a.chavePix, titular: a.nomeTitular, status: a.status, solicitadoEm: a.solicitadoEm, pagoEm: a.pagoEm
  }));
  const acoesSensiveis = new Set(['alterou_chave_pix', 'alterou_email', 'recuperacao_acesso_admin_usada', 'recuperacao_acesso_chave_incorreta', 'login_admin_sem_2fa', 'trocou_provedor_pagamento', 'alterou_comissao', 'alterou_permissao_antecipacao', 'desativou_usuario', 'reativou_usuario', 'reembolso_pedido', 'editou_bordero', 'gerou_cortesia']);
  const logSensivel = AUDITORIA.filter(a => acoesSensiveis.has(a.acao)).slice(-100).reverse();
  const novosUsuarios7d = db.users.filter(u => u.createdAt && Date.now() - new Date(u.createdAt).getTime() < 7 * 86400000).length;
  res.json({
    geradoEm: new Date().toISOString(),
    segredos: {
      jwtSecret: JWT_SECRET === 'role_dev_secret_change_in_prod' ? 'PADRÃO (INSEGURO)' : 'configurado',
      encryptionKey: ENCRYPTION_KEY ? 'configurada' : 'AUSENTE',
      encryptionKeyOldPresente: !!ENCRYPTION_KEY_OLD,
      adminRecoverySecret: process.env.ADMIN_RECOVERY_SECRET ? (process.env.ADMIN_RECOVERY_SECRET.length >= 24 ? 'configurado' : 'CURTO (<24)') : 'não configurado',
      mpAccessToken: MP_PLATFORM_TOKEN ? 'configurado' : 'ausente', mpWebhookSecret: MP_WEBHOOK_SECRET ? 'configurado' : 'AUSENTE',
      asaasApiKey: ASAAS_API_KEY ? 'configurada' : 'ausente', asaasWebhookToken: ASAAS_WEBHOOK_TOKEN ? 'configurado' : 'AUSENTE',
      resendApiKey: RESEND_API_KEY ? 'configurada' : 'ausente'
    },
    sessoesInvalidasAntesDe: db.sessoesInvalidasAntesDe || null,
    admins, produtoresPix, adiantamentos, logSensivel, novosUsuarios7d,
    totalUsuarios: db.users.length, dicaMascara: mascarar('exemplo1234')
  });
});
// Derruba TODAS as sessões ativas (todo mundo precisa entrar de novo). Use ao suspeitar de vazamento de token/segredo.
app.post('/api/admin/seguranca/encerrar-sessoes', auth, adminOnly, rateLimit(60000, 5), (req, res) => {
  db.sessoesInvalidasAntesDe = Date.now();
  saveDB(db);
  registrarAuditoria(req.user, 'encerrou_todas_as_sessoes', { ip: ipDoCliente(req) });
  res.json({ ok: true, mensagem: 'Todas as sessões foram encerradas. Entre novamente.' });
});

// ── DICAS PRA PRODUTORES (vídeo/PDF) — o admin publica, todo produtor vê no próprio painel ──
app.get('/api/produtor/dicas', auth, organizadorOnly, (req, res) => {
  const dicas = db.dicasProdutores || {};
  res.json({
    titulo: dicas.titulo || '', descricao: dicas.descricao || '',
    videoYoutubeId: extrairYoutubeId(dicas.videoUrl || ''),
    temPdf: !!dicas.pdfBase64, pdfNome: dicas.pdfNome || '',
    atualizadoEm: dicas.atualizadoEm || null
  });
});
app.get('/api/produtor/dicas/pdf', auth, organizadorOnly, (req, res) => {
  const dicas = db.dicasProdutores || {};
  if (!dicas.pdfBase64) return res.status(404).send('Nenhum PDF disponível.');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${dicas.pdfNome || 'dicas.pdf'}"`);
  res.send(Buffer.from(dicas.pdfBase64, 'base64'));
});
// ── Gestão do webhook do Asaas direto pela nossa API — evita depender de encontrar o botão certo
// no painel deles, que pode variar ou ser difícil de localizar quando a fila é pausada.
app.get('/api/admin/asaas-webhooks', auth, adminOnly, async (req, res) => {
  if (!ASAAS_API_KEY) return res.status(400).json({ error: 'Asaas não está configurado.' });
  try {
    const resposta = await asaasFetch('/webhooks');
    if (!resposta.ok) return res.status(400).json({ error: 'Erro ao consultar webhooks no Asaas.', detalhes: resposta.data });
    res.json({ webhooks: resposta.data.data || [] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/admin/asaas-webhooks/:id/reativar', auth, adminOnly, async (req, res) => {
  if (!ASAAS_API_KEY) return res.status(400).json({ error: 'Asaas não está configurado.' });
  try {
    const resposta = await asaasFetch(`/webhooks/${req.params.id}`, { method: 'PUT', body: JSON.stringify({ interrupted: false }) });
    if (!resposta.ok) return res.status(400).json({ error: resposta.data?.errors?.[0]?.description || 'Erro ao reativar o webhook.', detalhes: resposta.data });
    registrarAuditoria(req.user, 'reativou_webhook_asaas', { webhookId: req.params.id });
    res.json({ ok: true, webhook: resposta.data });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/admin/dicas', auth, adminOnly, (req, res) => {
  const dicas = db.dicasProdutores || {};
  res.json({ titulo: dicas.titulo || '', descricao: dicas.descricao || '', videoUrl: dicas.videoUrl || '', pdfNome: dicas.pdfNome || '', temPdf: !!dicas.pdfBase64, atualizadoEm: dicas.atualizadoEm || null });
});
app.patch('/api/admin/dicas', auth, adminOnly, (req, res) => {
  const { titulo, descricao, videoUrl, pdfBase64, pdfNome, removerPdf } = req.body;
  if (!db.dicasProdutores) db.dicasProdutores = {};
  if (titulo !== undefined) db.dicasProdutores.titulo = sanitize(titulo, 150);
  if (descricao !== undefined) db.dicasProdutores.descricao = sanitize(descricao, 2000);
  if (videoUrl !== undefined) db.dicasProdutores.videoUrl = videoUrl && extrairYoutubeId(videoUrl) ? sanitize(videoUrl, 200) : '';
  if (removerPdf) { db.dicasProdutores.pdfBase64 = ''; db.dicasProdutores.pdfNome = ''; }
  else if (pdfBase64) {
    // Limite generoso (~9MB em base64) — arquivo grande demais é rejeitado com mensagem clara
    if (pdfBase64.length > 9_000_000) return res.status(400).json({ error: 'PDF grande demais (limite aproximado de 6-7MB). Tente compactar o arquivo.' });
    db.dicasProdutores.pdfBase64 = pdfBase64;
    db.dicasProdutores.pdfNome = sanitize(pdfNome || 'dicas.pdf', 100);
  }
  db.dicasProdutores.atualizadoEm = new Date().toISOString();
  saveDB(db);
  registrarAuditoria(req.user, 'atualizou_dicas_produtores', { titulo: db.dicasProdutores.titulo });
  res.json({ ok: true });
});

app.get('/api/admin/mensagens', auth, adminOnly, (req, res) => {
  res.json({ mensagens: MENSAGENS.slice().reverse() });
});
app.patch('/api/admin/mensagens/:id', auth, adminOnly, (req, res) => {
  const msg = MENSAGENS.find(m => m.id === req.params.id);
  if (!msg) return res.status(404).json({ error: 'Mensagem não encontrada.' });
  if (req.body.respondida !== undefined) msg.respondida = !!req.body.respondida;
  persistMensagens();
  res.json({ ok: true });
});

app.get('/api/public/cidades', rateLimit(60000, 60), (req, res) => {
  const cidades = [...new Set(EVENTOS.filter(e => e.status === 'publicado' && e.cidade).map(e => e.cidade))].sort();
  res.json({ cidades });
});

// Dados organizados pra home: carrossel de mais vistos, destaques escolhidos pelo admin, e a lista
// de categorias que têm pelo menos um evento publicado (pras abas por formato).
app.get('/api/public/home', rateLimit(60000, 60), (req, res) => {
  const publicados = EVENTOS.filter(e => e.status === 'publicado' && parseDataLocal(e.dataEvento) >= new Date(Date.now() - 86400000));
  const mapear = (e) => {
    const precos = e.lotes.filter(l => l.ativo && !l.cortesia).map(l => l.preco);
    return { slug: e.slug, nome: e.nome, dataEvento: e.dataEvento, horaEvento: e.horaEvento, cidade: e.cidade, local: e.local, categoria: e.categoria, imagemCapa: e.imagemCapa, bannerLargo: e.bannerLargo || '', precoMin: precos.length ? Math.min(...precos) : 0 };
  };
  const maisVistos = publicados.slice().sort((a, b) => (b.visualizacoes || 0) - (a.visualizacoes || 0)).slice(0, 8).map(mapear);
  const destaques = publicados.filter(e => e.destaque).sort((a,b) => parseDataLocal(a.dataEvento) - parseDataLocal(b.dataEvento)).map(mapear);
  const categorias = [...new Set(publicados.map(e => e.categoria).filter(Boolean))];
  res.json({ maisVistos, destaques, categorias });
});

app.get('/api/public/eventos', rateLimit(60000, 60), (req, res) => {
  const { cidade, categoria, busca } = req.query;
  let lista = EVENTOS.filter(e => e.status === 'publicado' && parseDataLocal(e.dataEvento) >= new Date(Date.now() - 86400000));
  if (cidade) lista = lista.filter(e => e.cidade.toLowerCase() === String(cidade).toLowerCase());
  if (categoria) lista = lista.filter(e => e.categoria.toLowerCase() === String(categoria).toLowerCase());
  if (busca) { const b = String(busca).toLowerCase(); lista = lista.filter(e => e.nome.toLowerCase().includes(b) || e.descricao.toLowerCase().includes(b)); }
  lista.sort((a,b) => parseDataLocal(a.dataEvento) - parseDataLocal(b.dataEvento));
  res.json({ eventos: lista.map(e => {
    const precos = e.lotes.filter(l=>l.ativo && !l.cortesia).map(l=>l.preco);
    return { slug: e.slug, nome: e.nome, dataEvento: e.dataEvento, horaEvento: e.horaEvento, cidade: e.cidade, local: e.local, categoria: e.categoria, imagemCapa: e.imagemCapa, precoMin: precos.length?Math.min(...precos):0 };
  })});
});

// Serve a imagem de capa como arquivo de verdade (ela é guardada em base64 no banco) —
// necessário pra redes sociais (WhatsApp, Instagram, etc.) conseguirem gerar preview do link.
app.get('/api/public/eventos/:slug/imagem', (req, res) => {
  const ref = db.ticketSlugs[req.params.slug];
  if (!ref) return res.status(404).send('Não encontrado.');
  const ev = EVENTOS.find(e => e.id === ref.eventoId);
  if (!ev || !ev.imagemCapa || !ev.imagemCapa.startsWith('data:image/')) return res.status(404).send('Sem imagem.');
  const match = ev.imagemCapa.match(/^data:(image\/\w+);base64,(.+)$/);
  if (!match) return res.status(404).send('Formato inválido.');
  const [, mime, base64Data] = match;
  res.setHeader('Content-Type', mime);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.send(Buffer.from(base64Data, 'base64'));
});

// Consulta se o comprador logado tem assinatura ATIVA com o produtor desse evento — usado na tela
// de compra pra oferecer o desconto/cortesia do plano, se ele tiver e quiser usar.
app.get('/api/public/eventos/:slug/minha-assinatura', auth, (req, res) => {
  const ref = db.ticketSlugs[req.params.slug];
  if (!ref) return res.status(404).json({ error: 'Evento não encontrado.' });
  const ev = EVENTOS.find(e => e.id === ref.eventoId);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const meusPlanosDoProdutor = new Set(PLANOS.filter(p => p.produtorId === ev.organizadorId).map(p => p.id));
  const assinatura = ASSINATURAS.find(a => a.assinanteUserId === req.user.id && a.status === 'ativa' && meusPlanosDoProdutor.has(a.planoId));
  if (!assinatura) return res.json({ temAssinatura: false });
  const plano = PLANOS.find(p => p.id === assinatura.planoId);
  res.json({
    temAssinatura: true, planoNome: plano.nome,
    descontoPercentual: plano.descontoPercentual,
    cortesiasDisponiveis: Math.max(0, plano.cortesiasPorCiclo - (assinatura.cortesiasUsadasNesteCiclo || 0))
  });
});

app.get('/api/public/eventos/:slug', rateLimit(60000, 60), (req, res) => {
  const ref = db.ticketSlugs[req.params.slug];
  if (!ref) return res.status(404).json({ error: 'Evento não encontrado.' });
  const ev = EVENTOS.find(e => e.id === ref.eventoId);
  if (!ev || ev.status !== 'publicado') return res.status(404).json({ error: 'Evento não encontrado ou não publicado.' });
  ev.visualizacoes = (ev.visualizacoes || 0) + 1;
  // Guarda também as visualizações POR DIA (fuso de Brasília), pro relatório poder filtrar por período.
  // "visualizacoesDesde" marca quando esse registro diário começou — antes disso só existia o total.
  { const diaBR = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
    if (!ev.visualizacoesPorDia) { ev.visualizacoesPorDia = {}; ev.visualizacoesDesde = diaBR; }
    ev.visualizacoesPorDia[diaBR] = (ev.visualizacoesPorDia[diaBR] || 0) + 1; }
  persistEventos();
  const organizador = db.users.find(u => u.id === ev.organizadorId);
  const lotesPublicos = ev.lotes.filter(l => l.ativo && !l.exclusivoPromoter && l.vendidos < l.qtdTotal)
    .map(l => ({ id: l.id, nome: l.nome, preco: l.preco, cortesia: l.cortesia, disponivel: Math.floor((l.qtdTotal - l.vendidos) / pessoasPorUnidadeLote(l.nome)), imagemUrl: l.imagemUrl || '' }));
  res.json({
    nome: ev.nome, descricao: ev.descricao, dataEvento: ev.dataEvento, horaEvento: ev.horaEvento,
    local: ev.local, cidade: ev.cidade, categoria: ev.categoria, imagemCapa: ev.imagemCapa, cores: ev.cores,
    videoYoutubeId: extrairYoutubeId(ev.videoUrl || ''),
    lotes: lotesPublicos, pixels: ev.pixels, testMode: isTestToken(MP_PLATFORM_TOKEN),
    feePercent: db.marketplaceFeePercent || 10,
    taxaPagamento: taxaPagamentoPublica(),
    mpPublicKey: MP_PUBLIC_KEY,
    googleClientId: GOOGLE_CLIENT_ID || undefined,
    suporteWhatsapp: SUPORTE_WHATSAPP || undefined,
    provedorPagamento: db.provedorPagamento,
    mapaAssentos: ev.mapaAssentos?.ativo ? ev.mapaAssentos : null,
    mapaSecoes: ev.mapaSecoes?.ativo ? ev.mapaSecoes : null,
    mapaVenuePb: ev.mapaVenuePb || null,
    mapaRegioes: ev.mapaRegioes || [],
    mapaVenuePdf: ev.mapaVenuePdf || '',
    mapaVenueZonas: ev.mapaVenueZonas || [],
    assentosOcupados: (ev.mapaAssentos?.ativo || ev.mapaSecoes?.ativo) ? (ev.assentosOcupados || []) : [],
    organizador: { nome: organizador?.nomePublico || organizador?.nome, slug: organizador?.organizadorSlug, verificado: !!organizador?.verificado }
  });
});

// Validação de cupom em tempo real — permite mostrar o desconto real antes do pagamento
app.get('/api/public/eventos/:slug/cupom/:codigo', rateLimit(60000, 60), (req, res) => {
  const ref = db.ticketSlugs[req.params.slug];
  if (!ref) return res.status(404).json({ error: 'Evento não encontrado.' });
  const ev = EVENTOS.find(e => e.id === ref.eventoId);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const cupomObj = ev.cupons.find(c => c.codigo === String(req.params.codigo).toUpperCase().trim() && c.ativo);
  if (!cupomObj) return res.status(404).json({ error: 'Cupom inválido ou expirado.' });
  if (cupomObj.usosMax > 0 && cupomObj.usosAtuais >= cupomObj.usosMax) return res.status(400).json({ error: 'Cupom esgotado.' });
  const lotesIdsCupom = (cupomObj.lotesIds || []).filter(id => ev.lotes.some(l => l.id === id));
  res.json({ codigo: cupomObj.codigo, tipo: cupomObj.tipo, valor: cupomObj.valor, lotesIds: lotesIdsCupom, lotesNomes: lotesIdsCupom.map(id => ev.lotes.find(l => l.id === id).nome) });
});

app.get('/api/public/eventos/:slug/promoter/:codigoRef', rateLimit(60000, 60), (req, res) => {
  const ref = db.ticketSlugs[req.params.slug];
  if (!ref) return res.status(404).json({ error: 'Evento não encontrado.' });
  const ev = EVENTOS.find(e => e.id === ref.eventoId);
  const promoter = ev?.promoters.find(p => p.codigoRef === req.params.codigoRef && p.ativo);
  if (!promoter) return res.status(404).json({ error: 'Promoter não encontrado.' });
  const lotesExclusivos = ev.lotes.filter(l => l.ativo && l.vendidos < l.qtdTotal).map(l => ({ id: l.id, nome: l.nome, preco: l.preco, cortesia: l.cortesia, disponivel: Math.floor((l.qtdTotal - l.vendidos) / pessoasPorUnidadeLote(l.nome)) }));
  res.json({ promoterNome: promoter.nome, lotes: lotesExclusivos });
});
// ── CHECKOUT (com cupom, promoter e cortesia) ──
app.post('/api/public/checkout', rateLimit(60000, 20), async (req, res) => {
  let soltarReserva = () => {}; let pedidoIdDaReserva = null;
  try {
    const { slug, itens, comprador, cupom, ref } = req.body;
    const hostReq = req.get('host'); const protoReq = req.get('x-forwarded-proto') || 'https';
    const baseUrl = `${protoReq}://${hostReq}`;
    // Autenticação opcional — se o comprador estiver logado, vinculamos a compra à conta dele
    let compradorUserId = null;
    const authHeader = (req.headers['authorization'] || '').replace('Bearer ', '').trim();
    if (authHeader) { try { compradorUserId = jwt.verify(authHeader, JWT_SECRET).id; } catch(e) {} }
    // Bloqueia a compra até o e-mail estar confirmado — evita o problema de alguém digitar o e-mail
    // errado sem perceber e depois não conseguir encontrar o ingresso (nem por e-mail, nem aqui).
    if (compradorUserId) {
      const compradorConta = db.users.find(u => u.id === compradorUserId);
      if (compradorConta && !compradorConta.emailVerificado) {
        return res.status(403).json({ error: 'Confirme seu e-mail antes de continuar.', precisaConfirmarEmail: true });
      }
    }
    const ticketRef = db.ticketSlugs[slug];
    if (!ticketRef) return res.status(404).json({ error: 'Evento não encontrado.' });
    const ev = EVENTOS.find(e => e.id === ticketRef.eventoId);
    if (!ev || ev.status !== 'publicado') return res.status(404).json({ error: 'Vendas encerradas.' });
    if (!comprador?.nome || !comprador?.email) return res.status(400).json({ error: 'Nome e e-mail obrigatórios.' });
    // Nome do comprador: o Asaas pré-preenche "Nome impresso no cartão" com esse valor, e o antifraude recusa cartão
    // quando o nome parece um CPF/número (foi o que apareceu no print: CPF no campo do nome → "Não foi possível
    // processar seu pagamento"). Então recusamos aqui, com mensagem clara, ANTES de reservar ingresso ou cobrar.
    {
      const nomeBruto = String(comprador.nome || '');
      if ((nomeBruto.match(/\d/g) || []).length >= 3) return res.status(400).json({ error: 'Digite seu NOME completo no campo de nome (o CPF vai no campo CPF).' });
      const nomeLimpo = nomeBruto.replace(/[^A-Za-zÀ-ÿ' ]/g, ' ').replace(/\s+/g, ' ').trim();
      if (nomeLimpo.split(' ').filter(x => x.length > 0).length < 2) return res.status(400).json({ error: 'Digite seu nome completo (nome e sobrenome), como está no cartão.' });
      comprador.nome = nomeLimpo.slice(0, 100);
    }
    if (!Array.isArray(itens) || !itens.length) return res.status(400).json({ error: 'Selecione ao menos um ingresso.' });

    const organizador = db.users.find(u => u.id === ev.organizadorId);
    const assentosOcupadosAtuais = ev.assentosOcupados || [];
    const assentosSelecionadosNestePedido = [];

    // ── Validação (sem alterar nada ainda) ──
    let subtotal = 0, itensDetalhados = [];
    for (const it of itens) {
      const lote = ev.lotes.find(l => l.id === it.loteId);
      if (!lote || !lote.ativo) return res.status(400).json({ error: 'Lote indisponível.' });
      if (it.assento) {
        // Blindagem: nunca aceita um código de assento que seja literalmente a palavra "undefined"
        // (ou "null"/"nan") — isso indica um bug no frontend enviando um valor que não existe de
        // verdade, e se deixasse passar, várias áreas sem ID colapsariam pro mesmo identificador
        // corrompido, fazendo tudo aparecer como ocupado pra qualquer comprador depois.
        if (['undefined', 'null', 'nan', ''].includes(String(it.assento).toLowerCase())) {
          return res.status(400).json({ error: 'Não foi possível identificar esse assento — atualize a página e escolha de novo.' });
        }
        // Compra com assento marcado — cada assento é único, sem quantidade agregada
        if (assentosOcupadosAtuais.includes(it.assento) || assentosSelecionadosNestePedido.includes(it.assento)) {
          return res.status(400).json({ error: `O assento ${it.assento} já foi vendido ou está reservado por outra pessoa. Escolha outro.` });
        }
        assentosSelecionadosNestePedido.push(it.assento);
        subtotal += lote.preco;
        itensDetalhados.push({ loteId: lote.id, qtd: 1, precoUnit: lote.preco, loteNome: lote.nome, assento: it.assento });
        continue;
      }
      const qtd = Math.max(1, parseInt(it.qtd) || 1);
      const pessoasUnidade = pessoasPorUnidadeLote(lote.nome);
      if (lote.vendidos + qtd * pessoasUnidade > lote.qtdTotal) return res.status(400).json({ error: `Apenas ${Math.floor((lote.qtdTotal - lote.vendidos) / pessoasUnidade)} disponíveis em "${lote.nome}".` });
      subtotal += lote.preco * qtd;
      // Nomes das pessoas adicionais (pra lotes Duplo/Quádruplo) — o comprador leva o próprio nome
      // automaticamente, então só recebemos os nomes de quem MAIS vai usar os ingressos desse item.
      const nomesEsperados = qtd * pessoasUnidade - 1;
      const nomesAdicionais = nomesEsperados > 0 && Array.isArray(it.nomesAdicionais)
        ? it.nomesAdicionais.slice(0, nomesEsperados).map(n => sanitize(n || '', 100))
        : [];
      itensDetalhados.push({ loteId: lote.id, qtd, precoUnit: lote.preco, loteNome: lote.nome, nomesAdicionais });
    }

    // ── Reserva IMEDIATA (crítico pra alta concorrência) ──
    // Tudo isso roda de forma síncrona, sem nenhum "await" desde a leitura de `lote.vendidos` até aqui —
    // o Node.js garante que nenhuma outra requisição "fura a fila" no meio disso. Reservar aqui (e não
    // só na confirmação do pagamento, minutos depois) é o que impede duas pessoas ganharem o mesmo
    // último ingresso/assento num pico de acesso simultâneo. A reserva é revertida automaticamente se
    // o pagamento for recusado, cancelado ou expirar sem confirmação (ver liberarReservaPedido).
    for (const it of itensDetalhados) {
      const lote = ev.lotes.find(l => l.id === it.loteId);
      if (lote && !it.assento) lote.vendidos = (lote.vendidos || 0) + it.qtd * pessoasPorUnidadeLote(lote.nome);
    }
    if (assentosSelecionadosNestePedido.length) {
      ev.assentosOcupados = [...assentosOcupadosAtuais, ...assentosSelecionadosNestePedido];
    }
    persistEventos();
    // Se QUALQUER validação/erro abaixo interromper a compra (CPF, CEP, cupom, erro do Asaas/MP...), devolve a
    // reserva feita acima. Antes ela ficava presa pra sempre: o pedido nem chegava a existir, então a rotina de
    // limpeza nunca encontrava nada pra liberar — cada tentativa falha "comia" ingressos/assentos do estoque.
    let reservaDevolvida = false;
    soltarReserva = () => {
      if (reservaDevolvida) return;
      reservaDevolvida = true;
      liberarReservaPedido({ itens: itensDetalhados }, ev);
    };

    // Aplica cupom
    let desconto = 0, cupomObj = null;
    if (cupom) {
      cupomObj = ev.cupons.find(c => c.codigo === String(cupom).toUpperCase().trim() && c.ativo);
      if (!cupomObj) return soltarReserva(), res.status(400).json({ error: 'Cupom inválido ou expirado.' });
      if (cupomObj.usosMax > 0 && cupomObj.usosAtuais >= cupomObj.usosMax) return soltarReserva(), res.status(400).json({ error: 'Cupom esgotado.' });
      // O desconto incide só sobre os ingressos que o cupom cobre (todos, ou os lotes escolhidos pelo produtor).
      const baseCupom = baseDescontoCupom(cupomObj, itensDetalhados);
      if (baseCupom <= 0 && (cupomObj.lotesIds || []).length) {
        const nomes = cupomObj.lotesIds.map(id => ev.lotes.find(l => l.id === id)?.nome).filter(Boolean).join(', ');
        return soltarReserva(), res.status(400).json({ error: `Este cupom vale apenas para: ${nomes || 'outros ingressos'}. Adicione um desses ingressos para usá-lo.` });
      }
      desconto = cupomObj.tipo === 'fixo' ? cupomObj.valor : Math.round(baseCupom * (cupomObj.valor/100) * 100) / 100;
      desconto = Math.min(desconto, baseCupom);
    }
    // Benefícios do Clube de Assinantes — só aplica se o comprador estiver logado, tiver assinatura
    // ATIVA com esse produtor especificamente, e tiver optado por usar o benefício nessa compra.
    let assinaturaAtivaDoProdutor = null;
    if (compradorUserId) {
      const meusPlanosDoProdutor = new Set(PLANOS.filter(p => p.produtorId === ev.organizadorId).map(p => p.id));
      assinaturaAtivaDoProdutor = ASSINATURAS.find(a => a.assinanteUserId === compradorUserId && a.status === 'ativa' && meusPlanosDoProdutor.has(a.planoId));
    }
    const planoDaAssinatura = assinaturaAtivaDoProdutor ? PLANOS.find(p => p.id === assinaturaAtivaDoProdutor.planoId) : null;
    if (planoDaAssinatura && req.body.usarDescontoAssinatura && planoDaAssinatura.descontoPercentual > 0) {
      // O desconto da assinatura substitui o cupom (não soma) — evita empilhar dois descontos e
      // fica mais simples de explicar pro comprador qual desconto está sendo usado.
      const descontoAssinatura = Math.round(subtotal * (planoDaAssinatura.descontoPercentual/100) * 100) / 100;
      if (descontoAssinatura > desconto) { desconto = descontoAssinatura; cupomObj = null; }
    }
    let cortesiaAssinaturaUsada = false;
    if (planoDaAssinatura && req.body.usarCortesiaAssinatura
        && assinaturaAtivaDoProdutor.cortesiasUsadasNesteCiclo < planoDaAssinatura.cortesiasPorCiclo
        && itensDetalhados.length) {
      // Usa a cortesia no item mais barato do carrinho (só uma unidade dele) — assim o comprador
      // aproveita o benefício sem precisar escolher manualmente qual ingresso vai ficar grátis.
      const itemMaisBarato = itensDetalhados.reduce((menor, it) => it.precoUnit < menor.precoUnit ? it : menor, itensDetalhados[0]);
      desconto = Math.min(desconto + itemMaisBarato.precoUnit, subtotal);
      cortesiaAssinaturaUsada = true;
    }
    // valorIngressos é o que o produtor recebe integralmente (100%).
    // A taxa administrativa é cobrada À PARTE, como acréscimo pago pelo comprador — não sai do valor do produtor.
    const valorIngressos = Math.round((subtotal - desconto) * 100) / 100;
    const feePercent = db.marketplaceFeePercent || 10;
    const taxaAdministrativa = Math.round(valorIngressos * (feePercent/100) * 100) / 100;
    // Crédito de indicação: só pode abater da taxa administrativa (nunca do valor do produtor),
    // então o repasse ao produtor nunca é afetado por esse benefício.
    let creditoAplicado = 0;
    const compradorLogado = compradorUserId ? db.users.find(u => u.id === compradorUserId) : null;
    if (req.body.usarCredito && compradorLogado?.saldoCredito > 0) {
      creditoAplicado = Math.min(compradorLogado.saldoCredito, taxaAdministrativa);
      creditoAplicado = Math.round(creditoAplicado * 100) / 100;
    }
    const total = Math.round((valorIngressos + taxaAdministrativa - creditoAplicado) * 100) / 100;

    // Promoter (referência de venda)
    let promoterObj = ref ? ev.promoters.find(p => p.codigoRef === ref && p.ativo) : null;

    const pedidoId = uuidv4();
    pedidoIdDaReserva = pedidoId;

    // CORTESIA / valor zero — não precisa Mercado Pago, aprova na hora (sem taxa, pois não há cobrança)
    if (valorIngressos <= 0) {
      const pedido = {
        id: pedidoId, eventoId: ev.id, status: 'pago', pagoEm: new Date().toISOString(),
        comprador: { nome: sanitize(comprador.nome,100), email: comprador.email, telefone: sanitize(comprador.telefone||'',30) },
        compradorUserId,
        itens: itensDetalhados, subtotal, desconto, valorIngressos: 0, taxaAdministrativa: 0, total: 0, cupomUsado: cupomObj?.codigo || null,
        promoterRef: promoterObj?.id || null, mpPaymentId: 'CORTESIA', tickets: [], createdAt: new Date().toISOString(),
        assinaturaBeneficioId: assinaturaAtivaDoProdutor?.id || null, cortesiaAssinaturaUsada, cortesiaAssinaturaDebitada: false
      };
      gerarTicketsEAtualizar(ev, pedido, cupomObj, promoterObj);
      PEDIDOS.push(pedido); persistPedidos(); persistEventos();
      // Como esse pedido já nasce pago (não passa por confirmação de pagamento depois), debitamos
      // a cortesia da assinatura imediatamente.
      if (cortesiaAssinaturaUsada && assinaturaAtivaDoProdutor && !pedido.cortesiaAssinaturaDebitada) {
        assinaturaAtivaDoProdutor.cortesiasUsadasNesteCiclo = (assinaturaAtivaDoProdutor.cortesiasUsadasNesteCiclo || 0) + 1;
        pedido.cortesiaAssinaturaDebitada = true;
        persistAssinaturas();
      }
      pedido.emailEnviado = await enviarEmailIngressos(pedido, ev, baseUrl);
      persistPedidos();
      return res.json({ ok: true, pedidoId, cortesia: true });
    }

    if (db.provedorPagamento === 'asaas' && !ASAAS_API_KEY) return soltarReserva(), res.status(500).json({ error: 'Pagamento indisponível no momento. Peça ao administrador para configurar o Asaas.' });
    if (db.provedorPagamento === 'mercadopago' && !MP_PLATFORM_TOKEN) return soltarReserva(), res.status(500).json({ error: 'Pagamento indisponível no momento. Peça ao administrador para configurar o Mercado Pago.' });

    const { metodo, cpf, token, installments, paymentMethodId, issuerId, deviceId, cep, numero } = req.body;
    const cpfLimpo = sanitize(cpf || '', 20).replace(/[^\d]/g, '');
    if (!cpfLimpo || cpfLimpo.length !== 11) return soltarReserva(), res.status(400).json({ error: 'CPF do comprador é obrigatório e deve ter 11 dígitos.' });

    // Garante um número "limpo" com exatamente 2 casas decimais — evita rejeição da API por formatação
    // Parcelas escolhidas na tela (1 a 3; cada parcela precisa ter ao menos R$ 5) e taxa de pagamento repassada ao comprador
    const parcelasEscolhidas = metodo === 'cartao' ? Math.min(3, Math.max(1, Math.min(Math.floor(total / 5) || 1, parseInt(installments) || 1))) : 1;
    let provedorPedido = provedorDoPedido(metodo, total); // pode diferir do provedor global (roteamento do PIX)
    let taxaPag = calcularTaxaPagamento(total, metodo, parcelasEscolhidas, provedorPedido);
    let taxaPagamento = taxaPag.taxa;
    let totalFinal = Math.round((total + taxaPagamento) * 100) / 100;
    let valorCobranca = Number(totalFinal.toFixed(2));
    if (!(valorCobranca > 0)) return soltarReserva(), res.status(400).json({ error: 'Valor de cobrança inválido.' });

    const descricao = `${ev.nome} — ${itensDetalhados.map(it => it.loteNome).join(', ')}`.slice(0, 250);

    const pedidoBase = {
      id: pedidoId, eventoId: ev.id, status: 'pendente',
      comprador: { nome: sanitize(comprador.nome,100), email: comprador.email, telefone: sanitize(comprador.telefone||'',30), cpf: cpfLimpo },
      compradorUserId, provedorPagamento: provedorPedido, metodoEscolhido: ['pix','cartao','boleto'].includes(req.body.metodo) ? req.body.metodo : null,
      itens: itensDetalhados, subtotal, desconto, valorIngressos, taxaAdministrativa, creditoAplicado, taxaPagamento, taxaPagamentoCategoria: taxaPag.categoria || null, parcelasEscolhidas, total: totalFinal, cupomUsado: cupomObj?.codigo || null, promoterRef: promoterObj?.id || null,
      mpPaymentId: null, tickets: [], createdAt: new Date().toISOString(),
      assinaturaBeneficioId: assinaturaAtivaDoProdutor?.id || null, cortesiaAssinaturaUsada, cortesiaAssinaturaDebitada: false,
      // Se o pagamento não for confirmado até esse horário, a reserva do ingresso/assento é liberada
      // automaticamente (ver job de limpeza mais abaixo) — evita que tentativas abandonadas travem
      // vagas pra sempre num evento concorrido.
      // Prazo generoso (90 min) — dá margem confortável além do prazo de 60 min que o próprio
      // Asaas usa pra sessão de checkout, e cobre bem o tempo que alguém pode levar pra pagar um PIX.
      expiraEm: new Date(Date.now() + 90 * 60000).toISOString()
    };

    // ── PIX ROTEADO: com o Asaas como principal, o PIX deste pedido sai pelo Mercado Pago (tarifa em % em vez de valor fixo) ──
    // Se o Mercado Pago falhar por qualquer motivo, o pedido cai de volta no Asaas — o comprador nunca fica sem forma de pagar.
    if (provedorPedido === 'mercadopago' && db.provedorPagamento === 'asaas') {
      try {
        const pixBodyR = {
          transaction_amount: valorCobranca, description: descricao, payment_method_id: 'pix',
          payer: { email: comprador.email, first_name: sanitize(comprador.nome, 50), identification: { type: 'CPF', number: cpfLimpo } },
          external_reference: pedidoId, notification_url: `${baseUrl}/api/mp/webhook?ped=${pedidoId}`
        };
        const pixRespR = await fetch(`${MP_API}/v1/payments`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${MP_PLATFORM_TOKEN}`, 'X-Idempotency-Key': uuidv4() }, body: JSON.stringify(pixBodyR) });
        const pixDataR = await pixRespR.json();
        const tdR = (pixDataR.point_of_interaction && pixDataR.point_of_interaction.transaction_data) || {};
        if (!pixRespR.ok || !pixDataR.id || !tdR.qr_code) throw new Error(`MP respondeu ${pixRespR.status}: ${(Array.isArray(pixDataR.cause) && pixDataR.cause[0]?.description) || pixDataR.message || 'sem QR Code'}`);
        pedidoBase.mpPaymentId = String(pixDataR.id);
        pedidoBase.roteadoPix = true;
        PEDIDOS.push(pedidoBase); persistPedidosSync();
        console.log(`[Checkout PIX roteado → Mercado Pago] Pedido ${pedidoId} — payment id: ${pixDataR.id}, valor: R$${valorCobranca}`);
        return res.json({ ok: true, pedidoId, metodo: 'pix', provedor: 'mercadopago', qrCode: tdR.qr_code || '', qrCodeBase64: tdR.qr_code_base64 || '' });
      } catch (e) {
        console.error('[Roteamento PIX] Mercado Pago falhou — voltando para o Asaas:', e.message);
        provedorPedido = 'asaas';
        taxaPag = calcularTaxaPagamento(total, metodo, parcelasEscolhidas, 'asaas');
        taxaPagamento = taxaPag.taxa;
        totalFinal = Math.round((total + taxaPagamento) * 100) / 100;
        valorCobranca = Number(totalFinal.toFixed(2));
        Object.assign(pedidoBase, { provedorPagamento: 'asaas', taxaPagamento, taxaPagamentoCategoria: taxaPag.categoria || null, total: totalFinal, roteadoPix: false });
      }
    }

    // ── ASAAS — checkout hospedado (redireciona o comprador pra fatura do Asaas) ──
    if (provedorPedido === 'asaas') {
      try {
        // Produto "Asaas Checkout" — diferente da cobrança básica que usávamos antes, esse permite
        // configurar quantas parcelas oferecer no cartão (o antigo não tinha essa opção, por isso
        // o parcelamento não aparecia). Também aceita os dados do cliente direto, sem precisar
        // cadastrar um "customer" separado antes.
        // Com a taxa de parcelamento ligada, oferecemos EXATAMENTE o que foi cobrado: à vista = só pagamento único;
        // parcelado = só parcelamento até o nº de parcelas escolhido (assim ninguém parcela mais do que pagou pra parcelar).
        const taxaParcelasAtiva = db.taxaPagamentoConfig?.ativo && db.taxaPagamentoConfig?.cartaoParcelado;
        const chargeTypes = metodo !== 'cartao' ? ['DETACHED'] : taxaParcelasAtiva ? (parcelasEscolhidas > 1 ? ['INSTALLMENT'] : ['DETACHED']) : ['DETACHED', 'INSTALLMENT'];
        const billingTypesMap = { pix: ['PIX'], cartao: ['CREDIT_CARD'], boleto: ['BOLETO'] };
        const cepLimpo = (cep || '').replace(/[^\d]/g, '');

        // O Asaas exige endereço completo (rua, bairro, cidade) sempre que enviamos os dados do
        // cliente antecipadamente — não importa a forma de pagamento escolhida (PIX, cartão ou
        // boleto). Resolvemos isso consultando o CEP no ViaCEP (serviço público e gratuito) por
        // trás dos panos, assim o comprador só precisa digitar o CEP mesmo, em qualquer método.
        let enderecoResolvido = null, cepNaoExiste = false, viaCepIndisponivel = false;
        if (cepLimpo.length === 8) {
          try {
            const viaCepResp = await fetch(`https://viacep.com.br/ws/${cepLimpo}/json/`, { timeout: 6000 });
            const viaCepData = await viaCepResp.json();
            if (viaCepData.erro) cepNaoExiste = true;
            else enderecoResolvido = { address: viaCepData.logradouro || 'Endereço não informado', province: viaCepData.bairro || 'Centro', city: parseInt(viaCepData.ibge, 10) || undefined };
          } catch (e) { viaCepIndisponivel = true; console.error('Erro ao consultar CEP no ViaCEP:', e.message); }
        }
        // O CEP só é OBRIGATÓRIO pro cartão (antifraude). Antes o servidor exigia pra qualquer método, mas a tela
        // escondia o campo no PIX/boleto — o cliente recebia "CEP é obrigatório" sem ter onde digitar.
        // `precisaCep` avisa a tela pra mostrar o campo na hora.
        const exigeCep = metodo === 'cartao';
        if (exigeCep && cepLimpo.length !== 8) {
          return soltarReserva(), res.status(400).json({ error: 'Digite seu CEP (8 dígitos) para pagar com cartão.', precisaCep: true });
        }
        if (cepNaoExiste && exigeCep) {
          return soltarReserva(), res.status(400).json({ error: 'Não conseguimos localizar esse CEP. Confira e tente novamente.', precisaCep: true });
        }
        // ViaCEP fora do ar não pode travar a compra: segue com endereço genérico + o CEP informado.
        if (!enderecoResolvido && viaCepIndisponivel) enderecoResolvido = { address: 'Endereço não informado', province: 'Centro' };

        const checkoutBody = {
          billingTypes: billingTypesMap[metodo] || ['PIX', 'CREDIT_CARD'],
          chargeTypes,
          minutesToExpire: 60,
          externalReference: pedidoId,
          callback: {
            successUrl: `${baseUrl}/e/${slug}?pedido=${pedidoId}&status=success`,
            cancelUrl: `${baseUrl}/e/${slug}?pedido=${pedidoId}&status=pending`,
            expiredUrl: `${baseUrl}/e/${slug}?pedido=${pedidoId}&status=pending`,
          },
          // Um único item combinado (em vez de um por lote) evita qualquer risco de o total dos
          // itens não bater exatamente com o valor já calculado (com desconto de cupom/crédito
          // aplicado) — o valor cobrado sempre reflete exatamente o que já validamos.
          items: [{ name: ev.nome.slice(0, 30), description: descricao.slice(0, 150), quantity: 1, value: valorCobranca }],
          customerData: {
            name: comprador.nome, cpfCnpj: cpfLimpo, email: comprador.email,
            phone: (() => { let t = (comprador.telefone || '').replace(/[^\d]/g, ''); if (t.length > 11 && t.startsWith('55')) t = t.slice(2); return (t.length === 10 || t.length === 11) ? t : undefined; })(),
            // Endereço só vai quando temos um CEP válido (PIX/boleto podem seguir sem)
            ...(enderecoResolvido ? { postalCode: cepLimpo, addressNumber: numero || 'S/N', ...enderecoResolvido } : {})
          }
        };
        if (chargeTypes.includes('INSTALLMENT')) checkoutBody.installment = { maxInstallmentCount: taxaParcelasAtiva ? parcelasEscolhidas : 3 };

        const criacao = await asaasFetch('/checkouts', { method: 'POST', body: JSON.stringify(checkoutBody) });
        if (!criacao.ok) {
          const descErroAsaas = criacao.data.errors?.[0]?.description || 'Erro ao criar checkout no Asaas.';
          // Sem endereço e o Asaas reclamou dele → pede o CEP na tela (campo aparece sozinho)
          if (!enderecoResolvido && /endere|cep|postal|address|rua|bairro|cidade|province/i.test(descErroAsaas)) {
            console.error('[Checkout Asaas] Asaas exigiu endereço para', metodo, '→ pedindo CEP ao cliente. Detalhe:', descErroAsaas);
            return soltarReserva(), res.status(400).json({ error: 'Para concluir este pagamento precisamos do seu CEP. Digite abaixo e tente de novo.', precisaCep: true });
          }
          console.error('[Checkout Asaas] Asaas recusou a criação do checkout:', metodo, descErroAsaas);
          return soltarReserva(), res.status(400).json({ error: descErroAsaas });
        }
        pedidoBase.mpPaymentId = criacao.data.id; // guardamos o ID do checkout do Asaas nesse mesmo campo
        // Guarda ESSE id numa segunda propriedade, que NUNCA é sobrescrita depois — diferente de
        // mpPaymentId, que na confirmação do pagamento passa a guardar o ID do pagamento real (pro
        // reembolso funcionar). Em cobranças parceladas, da 2ª parcela em diante o Asaas manda a
        // notificação sem external_reference, só com "checkoutSession" — e sem esse campo intacto
        // pra comparar, o pedido nunca era encontrado, travando a confirmação das parcelas seguintes.
        pedidoBase.checkoutSessionAsaas = criacao.data.id;
        PEDIDOS.push(pedidoBase);
        // Gravação SÍNCRONA aqui — garante que o pedido já está de verdade em disco antes do
        // comprador ser redirecionado pro Asaas, fechando a janela de corrida que podia perder o
        // pedido em caso de reinício do servidor bem nesse instante.
        persistPedidosSync();
        console.log(`[Checkout Asaas] Pedido ${pedidoId} criado com sucesso — checkout id: ${criacao.data.id}, comprador: ${comprador.email}, valor: R$${valorCobranca}`);
        return res.json({ ok: true, pedidoId, metodo: 'asaas', invoiceUrl: criacao.data.link });
      } catch (e) { return soltarReserva(), res.status(500).json({ error: e.message }); }
    }

    if (metodo === 'pix') {
      const pixBody = {
        transaction_amount: valorCobranca, description: descricao, payment_method_id: 'pix',
        payer: { email: comprador.email, first_name: sanitize(comprador.nome,50), identification: { type: 'CPF', number: cpfLimpo } },
        external_reference: pedidoId, notification_url: `${baseUrl}/api/mp/webhook?ped=${pedidoId}`
      };
      console.log('Enviando pagamento PIX ao Mercado Pago:', JSON.stringify(pixBody));
      const pixResp = await fetch(`${MP_API}/v1/payments`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${MP_PLATFORM_TOKEN}`, 'X-Idempotency-Key': uuidv4(), ...(deviceId ? { 'X-meli-session-id': deviceId } : {}) }, body: JSON.stringify(pixBody) });
      const pixData = await pixResp.json();
      if (!pixResp.ok) {
        console.error('Mercado Pago recusou o PIX:', pixResp.status, JSON.stringify(pixData));
        const detalhe = Array.isArray(pixData.cause) && pixData.cause[0]?.description ? pixData.cause[0].description : pixData.message;
        return soltarReserva(), res.status(400).json({ error: detalhe || 'Erro ao gerar PIX.' });
      }
      pedidoBase.mpPaymentId = String(pixData.id);
      PEDIDOS.push(pedidoBase); persistPedidosSync();
      console.log(`[Checkout MP/PIX] Pedido ${pedidoId} criado com sucesso — payment id: ${pixData.id}, comprador: ${comprador.email}, valor: R$${valorCobranca}`);
      const td = pixData.point_of_interaction?.transaction_data || {};
      return res.json({ ok: true, pedidoId, metodo: 'pix', qrCode: td.qr_code || '', qrCodeBase64: td.qr_code_base64 || '', testMode: isTestToken(MP_PLATFORM_TOKEN) });
    }

    // Cartão
    if (!token || !paymentMethodId) return soltarReserva(), res.status(400).json({ error: 'Dados do cartão incompletos.' });
    // O Mercado Pago exige um mínimo de R$5,00 por parcela — limitamos aqui pra nunca enviar um
    // número de parcelas que resulte num valor de parcela abaixo disso (causa "Invalid transaction_amount").
    const maxParcelasPermitidas = Math.max(1, Math.floor(valorCobranca / 5));
    const parcelasSolicitadas = Math.max(1, parseInt(installments) || 1);
    const parcelasFinal = Math.min(parcelasSolicitadas, maxParcelasPermitidas);
    const [primeiroNome, ...restoNome] = (comprador.nome || '').trim().split(' ');
    const cardBody = {
      transaction_amount: valorCobranca, token, description: descricao,
      installments: parcelasFinal,
      payment_method_id: paymentMethodId, issuer_id: issuerId || undefined,
      capture: true,
      // 3D Secure: pede confirmação de identidade do titular do cartão direto com o banco emissor
      // quando a transação é considerada de risco — isso aumenta bastante a taxa de aprovação em
      // casos como o nosso (conta de produção recente), sem prejudicar quem já é de baixo risco
      // (nesses casos, segue aprovando direto, sem pedir nada extra ao comprador).
      three_d_secure_mode: 'optional',
      payer: {
        email: comprador.email, identification: { type: 'CPF', number: cpfLimpo },
        first_name: primeiroNome || undefined, last_name: restoNome.join(' ') || undefined,
        phone: comprador.telefone ? { number: comprador.telefone.replace(/[^\d]/g,'') } : undefined
      },
      additional_info: {
        items: itensDetalhados.map(it => ({ id: it.loteId, title: it.loteNome, quantity: it.qtd, unit_price: it.precoUnit, category_id: 'tickets' })),
        payer: { first_name: primeiroNome || undefined, last_name: restoNome.join(' ') || undefined, phone: comprador.telefone ? { number: comprador.telefone.replace(/[^\d]/g,'') } : undefined }
      },
      external_reference: pedidoId, notification_url: `${baseUrl}/api/mp/webhook?ped=${pedidoId}`
    };
    console.log('Enviando pagamento com cartão ao Mercado Pago:', JSON.stringify({ ...cardBody, token: '(oculto)' }), '| Device ID presente:', !!deviceId);
    const cardResp = await fetch(`${MP_API}/v1/payments`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${MP_PLATFORM_TOKEN}`, 'X-Idempotency-Key': uuidv4(), ...(deviceId ? { 'X-meli-session-id': deviceId } : {}) }, body: JSON.stringify(cardBody) });
    const cardData = await cardResp.json();
    if (!cardResp.ok) {
      console.error('Mercado Pago recusou o pagamento:', cardResp.status, JSON.stringify(cardData));
      const detalhe = Array.isArray(cardData.cause) && cardData.cause[0]?.description ? cardData.cause[0].description : cardData.message;
      return soltarReserva(), res.status(400).json({ error: detalhe || 'Erro ao processar pagamento.' });
    }

    pedidoBase.mpPaymentId = String(cardData.id);
    PEDIDOS.push(pedidoBase); persistPedidosSync();
    console.log(`[Checkout MP/Cartão] Pedido ${pedidoId} criado — payment id: ${cardData.id}, status inicial: ${cardData.status}, comprador: ${comprador.email}, valor: R$${valorCobranca}`);
    const pedidoSalvo = PEDIDOS.find(p => p.id === pedidoId);

    if (cardData.status === 'pending' && cardData.status_detail === 'pending_challenge' && cardData.three_ds_info) {
      // O banco pediu uma confirmação extra de identidade (3D Secure) — o pedido continua "pendente"
      // no nosso banco (o pagamento só será aprovado depois que o comprador concluir essa etapa com
      // o banco). O front-end mostra a tela de verificação do Mercado Pago pra isso acontecer.
      pedidoSalvo.mpPaymentId = String(cardData.id);
      persistPedidos();
      return res.json({ ok: true, pedidoId, status: 'challenge_3ds', paymentId: cardData.id, threeDsInfo: cardData.three_ds_info });
    } else if (cardData.status === 'approved') {
      await processarPagamentoAprovado(pedidoSalvo, cardData.id, baseUrl);
      return res.json({ ok: true, pedidoId, status: 'approved', tickets: pedidoSalvo.tickets });
    } else if (cardData.status === 'in_process' || cardData.status === 'pending') {
      return res.json({ ok: true, pedidoId, status: 'pending' });
    } else {
      console.error('Mercado Pago processou mas RECUSOU o pagamento:', '| status:', cardData.status, '| status_detail:', cardData.status_detail, '| payment_id:', cardData.id, '| pedido:', pedidoId);
      pedidoSalvo.status = 'recusado';
      liberarReservaPedido(pedidoSalvo, ev);
      persistPedidos();
      return res.json({ ok: false, pedidoId, status: 'rejected', motivo: traduzirMotivoRecusa(cardData.status_detail) });
    }
  } catch(e) {
    // Erro inesperado ANTES do pedido existir → devolve a reserva (se o pedido já foi salvo, a limpeza normal cuida dele)
    if (!pedidoIdDaReserva || !PEDIDOS.some(p => p.id === pedidoIdDaReserva)) soltarReserva();
    res.status(500).json({ error: e.message });
  }
});

function traduzirMotivoRecusa(detalhe) {
  const mapa = {
    cc_rejected_insufficient_amount: 'Saldo ou limite insuficiente.',
    cc_rejected_bad_filled_security_code: 'CVV incorreto. Confira os 3 (ou 4) dígitos no verso do cartão.',
    cc_rejected_bad_filled_date: 'Data de validade incorreta.',
    cc_rejected_bad_filled_other: 'Dados do cartão incorretos. Revise e tente novamente.',
    cc_rejected_bad_filled_card_number: 'Número do cartão incorreto.',
    cc_rejected_call_for_authorize: 'Seu banco precisa autorizar essa compra. Ligue para o banco ou tente outro cartão.',
    cc_rejected_card_disabled: 'Cartão desabilitado. Entre em contato com seu banco.',
    cc_rejected_duplicated_payment: 'Pagamento duplicado — você já tentou pagar esse valor recentemente.',
    cc_rejected_high_risk: 'Pagamento recusado por segurança. Tente outro cartão.',
    cc_rejected_max_attempts: 'Você atingiu o limite de tentativas. Tente outro cartão.',
    cc_rejected_other_reason: 'Seu banco recusou o pagamento. Tente outro cartão.'
  };
  return mapa[detalhe] || 'Pagamento não aprovado. Tente outro cartão ou use o PIX.';
}

// ════════════════════════════════════════════════════════
// ASAAS — checkout hospedado (comprador é redirecionado pra fatura do Asaas)
// ════════════════════════════════════════════════════════
async function asaasFetch(caminho, opcoes = {}) {
  const resp = await fetch(`${ASAAS_API}${caminho}`, {
    ...opcoes,
    headers: { 'Content-Type': 'application/json', 'access_token': ASAAS_API_KEY, ...(opcoes.headers || {}) }
  });
  const data = await resp.json().catch(() => ({}));
  return { ok: resp.ok, status: resp.status, data };
}

async function buscarOuCriarClienteAsaas(comprador, cpf) {
  const busca = await asaasFetch(`/customers?cpfCnpj=${cpf}`);
  if (busca.ok && busca.data.data && busca.data.data.length > 0) return busca.data.data[0].id;
  const criacao = await asaasFetch('/customers', {
    method: 'POST',
    body: JSON.stringify({ name: comprador.nome, email: comprador.email, cpfCnpj: cpf, phone: (comprador.telefone || '').replace(/[^\d]/g, '') || undefined })
  });
  if (!criacao.ok) throw new Error(criacao.data.errors?.[0]?.description || 'Erro ao cadastrar comprador no Asaas.');
  return criacao.data.id;
}


function gerarTicketsEAtualizar(ev, pedido, cupomObj, promoterObj) {
  pedido.tickets = [];
  if (!ev.assentosOcupados) ev.assentosOcupados = [];
  // NOTA: `lote.vendidos` e `ev.assentosOcupados` já foram reservados no momento do checkout
  // (ver rota de checkout), não incrementamos de novo aqui — só geramos os códigos dos ingressos.
  for (const it of pedido.itens) {
    if (it.assento) {
      pedido.tickets.push({ codigo: gerarCodigoTicket(), loteNome: it.loteNome, assento: it.assento, assentoLabel: assentoParaExibicao(it.assento, ev), usado: false, usadoEm: null, titularNome: pedido.comprador?.nome || '', titularEmail: pedido.comprador?.email || '' });
    } else {
      // Lotes "Duplo"/"Quádruplo" geram um ingresso PRA CADA PESSOA (com QR Code próprio), não um
      // só pra unidade comprada. O comprador leva o dele automaticamente; os nomes das demais
      // pessoas (se informados no checkout) vão pra cada ingresso adicional correspondente.
      const pessoasPorUnidade = pessoasPorUnidadeLote(it.loteNome);
      const nomesAdicionais = Array.isArray(it.nomesAdicionais) ? it.nomesAdicionais : [];
      let ponteiroNomes = 0;
      for (let unidade = 0; unidade < it.qtd; unidade++) {
        for (let pessoa = 0; pessoa < pessoasPorUnidade; pessoa++) {
          const ehTitularPrincipal = unidade === 0 && pessoa === 0;
          const nomeAdicional = ehTitularPrincipal ? null : (nomesAdicionais[ponteiroNomes++] || '');
          pedido.tickets.push({
            codigo: gerarCodigoTicket(), loteNome: it.loteNome, usado: false, usadoEm: null,
            titularNome: ehTitularPrincipal ? (pedido.comprador?.nome || '') : (nomeAdicional || pedido.comprador?.nome || ''),
            titularEmail: pedido.comprador?.email || ''
          });
        }
      }
    }
  }
  if (cupomObj) cupomObj.usosAtuais = (cupomObj.usosAtuais || 0) + 1;
  if (promoterObj) { promoterObj.vendas = (promoterObj.vendas || 0) + pedido.tickets.length; promoterObj.receita = (promoterObj.receita || 0) + (pedido.valorIngressos !== undefined ? pedido.valorIngressos : pedido.total); }
  ev.updatedAt = new Date().toISOString();
}

async function gerarPdfIngressos(pedido, ev) {
  const doc = new PDFDocument({ size: 'A4', margin: 0 });
  const chunks = [];
  doc.on('data', c => chunks.push(c));
  const done = new Promise((resolve, reject) => { doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });

  const PAGE_W = doc.page.width;
  const MARGIN = 40;
  const CONTENT_W = PAGE_W - MARGIN * 2;
  const LARANJA = '#C47B14';
  const LARANJA_CLARO = '#E8961A';
  const ESCURO = '#18160F';
  const CINZA = '#555555';
  const CINZA_CLARO = '#8A8378';
  const BORDA = '#E4DDD1';

  const tickets = pedido.tickets || [];
  for (let i = 0; i < tickets.length; i++) {
    const t = tickets[i];
    if (i > 0) doc.addPage({ size: 'A4', margin: 0 });

    // ── Faixa superior com a logo ──
    doc.rect(0, 0, PAGE_W, 80).fill(ESCURO);
    try {
      const logoPath = path.join(PUBLIC_DIR, 'logo.png');
      if (fs.existsSync(logoPath)) doc.image(logoPath, MARGIN, 20, { height: 40 });
    } catch (e) { console.error('Erro ao carregar logo no PDF:', e.message); }
    doc.fillColor('#FFFFFF').fontSize(19).font('Helvetica-Bold').text('LOTA', MARGIN + 48, 32);

    // ── Nome do evento e dados ──
    let y = 105;
    doc.fillColor(ESCURO).fontSize(21).font('Helvetica-Bold').text(ev.nome || 'Evento', MARGIN, y, { width: CONTENT_W });
    y = doc.y + 10;

    const dataStr = ev.dataEvento ? parseDataLocal(ev.dataEvento).toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: 'long', year: 'numeric' }) : '';
    doc.fillColor(CINZA).fontSize(11).font('Helvetica').text(`Data:  ${dataStr}${ev.horaEvento ? ' às ' + ev.horaEvento : ''}`, MARGIN, y);
    y = doc.y + 4;
    if (ev.local) { doc.text(`Local:  ${ev.local}${ev.cidade ? ', ' + ev.cidade : ''}`, MARGIN, y); y = doc.y + 4; }

    // ── Linha divisória ──
    y += 14;
    doc.moveTo(MARGIN, y).lineTo(PAGE_W - MARGIN, y).lineWidth(1).strokeColor(BORDA).stroke();
    y += 24;

    // ── Card do ingresso (formato talão, com linha pontilhada separando o QR) ──
    const cardH = 190;
    const cardY = y;
    const qrColW = 170;
    const infoColW = CONTENT_W - qrColW;

    doc.roundedRect(MARGIN, cardY, CONTENT_W, cardH, 10).lineWidth(1.2).strokeColor(BORDA).stroke();

    // Linha pontilhada vertical separando as duas seções
    const divisorX = MARGIN + infoColW;
    doc.save();
    doc.dash(4, { space: 4 }).moveTo(divisorX, cardY + 14).lineTo(divisorX, cardY + cardH - 14).strokeColor(BORDA).lineWidth(1.2).stroke();
    doc.undash();
    doc.restore();

    // Furinhos decorativos nas bordas do divisor (efeito "destacável")
    doc.circle(divisorX, cardY, 8).fill('#FFFFFF');
    doc.circle(divisorX, cardY + cardH, 8).fill('#FFFFFF');

    // ── Coluna esquerda: dados do ingresso ──
    const padX = MARGIN + 22;
    let iy = cardY + 22;
    doc.fillColor(CINZA_CLARO).fontSize(9).font('Helvetica-Bold').text('INGRESSO', padX, iy, { characterSpacing: 1.5 });
    iy += 22;
    doc.fillColor(CINZA_CLARO).fontSize(9).font('Helvetica-Bold').text('TITULAR', padX, iy, { characterSpacing: 1 });
    doc.fillColor(ESCURO).fontSize(13).font('Helvetica-Bold').text(t.titularNome || pedido.comprador?.nome || '', padX, iy + 13);
    iy += 42;
    doc.fillColor(CINZA_CLARO).fontSize(9).font('Helvetica-Bold').text('LOTE', padX, iy, { characterSpacing: 1 });
    doc.fillColor(ESCURO).fontSize(13).font('Helvetica-Bold').text(`${t.loteNome || ''}${t.assento ? '  •  ' + (t.assentoLabel || assentoParaExibicao(t.assento, ev)) : ''}`, padX, iy + 13, { width: infoColW - 40 });
    iy += 42;
    doc.fillColor(CINZA_CLARO).fontSize(9).font('Helvetica-Bold').text('CÓDIGO DO INGRESSO', padX, iy, { characterSpacing: 1 });
    doc.fillColor(LARANJA).fontSize(15).font('Helvetica-Bold').text(t.codigo, padX, iy + 13);

    // ── Coluna direita: QR Code ──
    try {
      const qrDataUrl = await QRCode.toDataURL(t.codigo, { width: 300, margin: 0 });
      const qrBuffer = Buffer.from(qrDataUrl.split(',')[1], 'base64');
      const qrSize = 118;
      doc.image(qrBuffer, divisorX + (qrColW - qrSize) / 2, cardY + (cardH - qrSize) / 2 - 6, { width: qrSize, height: qrSize });
      doc.fillColor(CINZA_CLARO).fontSize(8).font('Helvetica').text('Apresente na entrada', divisorX, cardY + (cardH - qrSize) / 2 + qrSize + 2, { width: qrColW, align: 'center' });
    } catch (e) {}

    // ── Rodapé ──
    const footY = cardY + cardH + 30;
    doc.fillColor(CINZA_CLARO).fontSize(9).font('Helvetica').text('Este ingresso é pessoal e intransferível. Apresente o QR Code (impresso ou no celular) na entrada do evento.', MARGIN, footY, { width: CONTENT_W });
    doc.fillColor(CINZA_CLARO).fontSize(9).text('Vendido com Lota — lotaticketeria.com.br', MARGIN, footY + 16);
  }
  doc.end();
  return done;
}

async function enviarEmailIngressos(pedido, ev, baseUrl) {
  console.log(`Preparando e-mail de ingressos para ${pedido.comprador?.email} (pedido ${pedido.id})`);
  if (!RESEND_API_KEY) { console.error('RESEND_API_KEY não configurada — e-mail de ingressos não enviado.'); return false; }
  if (!pedido.comprador?.email) { console.error('Pedido sem e-mail de comprador — não é possível enviar.'); return false; }
  const nomeEvento = ev.nome || 'Evento';
  const linkPdf = baseUrl ? `${baseUrl}/api/public/pedido/${pedido.id}/pdf` : '';
  const ticketsHtml = (pedido.tickets || []).map(t => `
    <div style="border:1px solid #2A2822;border-radius:10px;padding:16px;margin-bottom:10px;display:flex;align-items:center;gap:16px;background:#161410;">
      <img src="https://api.qrserver.com/v1/create-qr-code/?size=120x120&data=${encodeURIComponent(t.codigo)}" width="90" height="90" style="border-radius:8px;background:#fff;padding:4px" />
      <div><div style="font-family:monospace;font-weight:700;color:#C47B14;font-size:14px;">${t.codigo}</div><div style="font-size:12px;color:#A09880;margin-top:2px;">${esc(t.loteNome)}${t.assento?' · '+esc(t.assentoLabel||assentoParaExibicao(t.assento,ev)):''}</div></div>
    </div>`).join('');
  const html = `<div style="background:#0F0E0C;padding:32px 20px;font-family:Arial,sans-serif;color:#F0EDE8;"><div style="max-width:480px;margin:0 auto;">
    <div style="margin-bottom:4px;"><img src="${baseUrl}/logo-header.png" alt="Lota" height="28" style="vertical-align:middle;margin-right:8px"><span style="font-size:20px;font-weight:800;color:#C47B14;vertical-align:middle;">Lota</span></div>
    <p style="font-size:14px;color:#A09880;margin-bottom:24px;">Confirmação de compra</p>
    <h2 style="font-size:18px;margin-bottom:6px;">Seu ingresso para</h2>
    <p style="font-size:20px;font-weight:800;color:#fff;margin-bottom:20px;">${esc(nomeEvento)}</p>
    <p style="font-size:13px;color:#A09880;margin-bottom:16px;">Olá ${esc(pedido.comprador.nome)}, aqui estão seus ingressos:</p>
    ${ticketsHtml}
    ${linkPdf ? `<a href="${linkPdf}" style="display:block;text-align:center;background:#E8961A;color:#18160F;font-weight:800;padding:13px;border-radius:9px;text-decoration:none;font-size:14px;margin-top:18px;">📄 Abrir ingresso em PDF</a>` : ''}
    <p style="font-size:11px;color:#605848;margin-top:20px;">Apresente o QR Code na entrada. Se o PDF anexado não abrir, use o botão acima pra acessá-lo a qualquer momento.</p>
    </div></div>`;
  const payload = { from: RESEND_FROM, to: pedido.comprador.email, subject: `Seus ingressos — ${nomeEvento}`, html, text: htmlParaTexto(html) };
  if (SUPORTE_EMAIL) payload.reply_to = SUPORTE_EMAIL;
  try {
    const pdfBuffer = await gerarPdfIngressos(pedido, ev);
    payload.attachments = [{ filename: `ingresso-${(ev.slug || 'lota')}.pdf`, content: pdfBuffer.toString('base64') }];
    console.log(`PDF do ingresso gerado com sucesso (${pdfBuffer.length} bytes) para o pedido ${pedido.id}`);
  } catch (e) { console.error('Erro ao gerar PDF do ingresso — e-mail seguirá sem anexo, mas com o link de download:', e.message); }
  // Mesma chamada usada pelo código de cadastro: repete sozinha em falha passageira (limite por segundo,
  // erro do Resend) sem risco de mandar o ingresso duplicado, e registra o resultado pro admin.
  const r = await chamarResend(payload, `ingressos — ${nomeEvento}`);
  if (!r.ok) { console.error('Resend recusou o envio do e-mail de ingressos:', r.status, r.tipo, r.mensagem, `| pedido ${pedido.id} | tentativas: ${r.tentativas}`); return false; }
  console.log(`E-mail de ingressos enviado com sucesso para ${pedido.comprador.email} (pedido ${pedido.id})${r.tentativas > 1 ? ` — precisou de ${r.tentativas} tentativas` : ''}`);
  return true;
}

// ── WEBHOOK MERCADO PAGO ──
async function processarPagamentoAprovado(pedido, paymentId, baseUrl) {
  if (pedido.status === 'pago') return;
  // Pedido do Mercado Pago: guarda em segundo plano a tarifa REAL (valor cobrado − líquido recebido) para o DRE
  if (provedorDoPedidoGravado(pedido) === 'mercadopago' && MP_PLATFORM_TOKEN && /^\d+$/.test(String(paymentId))) {
    fetch(`${MP_API}/v1/payments/${paymentId}`, { headers: { 'Authorization': `Bearer ${MP_PLATFORM_TOKEN}` } })
      .then(r => r.json()).then(pay => { if (registrarTaxaMP(pedido, pay)) persistPedidos(); }).catch(() => {});
  }
  pedido.status = 'pago'; pedido.pagoEm = new Date().toISOString();
  // Debita a cortesia da assinatura só agora que o pagamento foi confirmado de verdade (nunca na
  // hora da reserva) — evita descontar cortesia de compras que acabam não sendo pagas.
  if (pedido.cortesiaAssinaturaUsada && !pedido.cortesiaAssinaturaDebitada && pedido.assinaturaBeneficioId) {
    const assinaturaBeneficio = ASSINATURAS.find(a => a.id === pedido.assinaturaBeneficioId);
    if (assinaturaBeneficio) {
      assinaturaBeneficio.cortesiasUsadasNesteCiclo = (assinaturaBeneficio.cortesiasUsadasNesteCiclo || 0) + 1;
      persistAssinaturas();
    }
    pedido.cortesiaAssinaturaDebitada = true;
  }
  const checkoutIdOriginal = String(paymentId);
  pedido.mpPaymentId = checkoutIdOriginal;
  // No Asaas, o "paymentId" que chega aqui (do webhook de Checkout ou da consulta de status) é o
  // ID do CHECKOUT, não do pagamento em si — e reembolso precisa do ID do pagamento de verdade.
  // Resolvemos isso buscando o pagamento pelo filtro "checkoutSession" (o jeito correto e oficial
  // de encontrar o pagamento gerado por uma sessão de checkout específica).
  if (pedido.provedorPagamento === 'asaas' && ASAAS_API_KEY) {
    try {
      const busca = await asaasFetch(`/payments?checkoutSession=${checkoutIdOriginal}`);
      if (busca.ok && busca.data.data && busca.data.data.length > 0) {
        pedido.mpPaymentId = String(busca.data.data[0].id);
      } else {
        console.error(`Não foi possível localizar o pagamento real da sessão de checkout ${checkoutIdOriginal} — reembolso desse pedido pode precisar do ID manual.`);
      }
    } catch (e) { console.error('Erro ao resolver pagamento real do Checkout Asaas:', e.message); }
  }
  // Debita o crédito de indicação usado nesse pedido — só agora que o pagamento foi confirmado de verdade,
  // pra não descontar crédito de um pagamento que acabe sendo recusado.
  if (pedido.creditoAplicado > 0 && pedido.compradorUserId) {
    const comprador = db.users.find(u => u.id === pedido.compradorUserId);
    if (comprador) { comprador.saldoCredito = Math.max(0, (comprador.saldoCredito || 0) - pedido.creditoAplicado); saveDB(db); }
  }
  const ev = EVENTOS.find(e => e.id === pedido.eventoId);
  if (ev) {
    // Se a reserva já tinha sido liberada antes (ex: pedido foi marcado "expirado" cedo demais, mas
    // o pagamento acabou confirmando depois), precisamos contar a vaga de novo — senão o lote fica
    // com a contagem de vendidos desatualizada, mesmo com o ingresso gerado corretamente.
    if (pedido.reservaLiberada) {
      for (const it of (pedido.itens || [])) {
        if (it.assento) { if (!ev.assentosOcupados) ev.assentosOcupados = []; if (!ev.assentosOcupados.includes(it.assento)) ev.assentosOcupados.push(it.assento); }
        else { const lote = ev.lotes.find(l => l.id === it.loteId); if (lote) lote.vendidos = (lote.vendidos || 0) + it.qtd * pessoasPorUnidadeLote(lote.nome); }
      }
      pedido.reservaLiberada = false;
    }
    const cupomObj = pedido.cupomUsado ? ev.cupons.find(c => c.codigo === pedido.cupomUsado) : null;
    const promoterObj = pedido.promoterRef ? ev.promoters.find(p => p.id === pedido.promoterRef) : null;
    gerarTicketsEAtualizar(ev, pedido, cupomObj, promoterObj);
    persistEventos();
    pedido.emailEnviado = await enviarEmailIngressos(pedido, ev, baseUrl);
  }
  persistPedidos();
  // Programa de indicação: concede crédito na PRIMEIRA compra de verdade (paga) do indicado
  if (pedido.compradorUserId && pedido.valorIngressos > 0) {
    await concederCreditoIndicacao(pedido.compradorUserId, baseUrl).catch(e => console.error('Erro ao conceder crédito de indicação:', e.message));
  }
}

const CREDITO_INDICACAO_VALOR = 10; // R$10 pra cada lado — ajustável aqui
async function concederCreditoIndicacao(compradorUserId, baseUrl) {
  const comprador = db.users.find(u => u.id === compradorUserId);
  if (!comprador || !comprador.indicadoPor || comprador.boasVindasCreditoConcedido) return;
  const indicador = db.users.find(u => u.id === comprador.indicadoPor);
  if (!indicador) return;
  comprador.boasVindasCreditoConcedido = true;
  comprador.saldoCredito = (comprador.saldoCredito || 0) + CREDITO_INDICACAO_VALOR;
  indicador.saldoCredito = (indicador.saldoCredito || 0) + CREDITO_INDICACAO_VALOR;
  saveDB(db);
  console.log(`Crédito de indicação concedido: ${comprador.email} e ${indicador.email} ganharam R$${CREDITO_INDICACAO_VALOR} cada.`);
  const htmlComprador = `<div style="background:#0F0E0C;padding:32px 20px;font-family:Arial,sans-serif;color:#F0EDE8;"><div style="max-width:480px;margin:0 auto;">
    <div style="margin-bottom:20px;"><img src="${baseUrl}/logo-header.png" alt="Lota" height="28" style="vertical-align:middle;margin-right:8px"><span style="font-size:20px;font-weight:800;color:#C47B14;vertical-align:middle;">Lota</span></div>
    <p style="font-size:14px;">Você ganhou <strong style="color:#4ADE80">R$ ${CREDITO_INDICACAO_VALOR.toFixed(2)}</strong> de crédito por ter usado um código de indicação na sua primeira compra!</p>
    <p style="font-size:12px;color:#A09880;margin-top:10px;">Use esse crédito na sua próxima compra na Lota.</p>
    </div></div>`;
  const htmlIndicador = `<div style="background:#0F0E0C;padding:32px 20px;font-family:Arial,sans-serif;color:#F0EDE8;"><div style="max-width:480px;margin:0 auto;">
    <div style="margin-bottom:20px;"><img src="${baseUrl}/logo-header.png" alt="Lota" height="28" style="vertical-align:middle;margin-right:8px"><span style="font-size:20px;font-weight:800;color:#C47B14;vertical-align:middle;">Lota</span></div>
    <p style="font-size:14px;">${esc(comprador.nome)}, que você indicou, fez a primeira compra! Você ganhou <strong style="color:#4ADE80">R$ ${CREDITO_INDICACAO_VALOR.toFixed(2)}</strong> de crédito.</p>
    <p style="font-size:12px;color:#A09880;margin-top:10px;">Continue indicando amigos pra ganhar mais créditos.</p>
    </div></div>`;
  await enviarEmailGenerico(comprador.email, 'Você ganhou crédito na Lota! 🎉', htmlComprador);
  await enviarEmailGenerico(indicador.email, 'Sua indicação rendeu crédito! 🎉', htmlIndicador);
}

app.post('/api/mp/webhook', async (req, res) => {
  try {
    // Notificações de ASSINATURA (clube de assinantes) — vêm com type diferente de "payment",
    // então tratamos ANTES do webhook de pagamento normal ignorar essas notificações.
    const tipoNotif = req.body?.type || req.query.type;
    if (tipoNotif === 'subscription_preapproval') {
      const idAssinaturaMp = req.body?.data?.id || req.query['data.id'];
      // Mesma verificação de assinatura usada pros pagamentos normais — sem isso, alguém poderia
      // forjar um POST fingindo que uma assinatura foi autorizada, sem nunca ter pago nada.
      if (!verificarAssinaturaMp(req, idAssinaturaMp)) {
        console.error('[Webhook MP] Assinatura inválida (notificação de assinatura) — ignorada.');
        return res.sendStatus(200);
      }
      const assinatura = ASSINATURAS.find(a => a.idExternoAssinatura === idAssinaturaMp);
      if (assinatura && MP_PLATFORM_TOKEN) {
        const consulta = await fetch(`${MP_API}/preapproval/${idAssinaturaMp}`, { headers: { 'Authorization': `Bearer ${MP_PLATFORM_TOKEN}` } });
        const dados = await consulta.json();
        if (consulta.ok) {
          if (dados.status === 'authorized' && assinatura.status !== 'ativa') {
            assinatura.status = 'ativa';
            assinatura.cicloAtualInicio = new Date().toISOString();
            assinatura.cicloAtualFim = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000).toISOString();
            assinatura.cortesiasUsadasNesteCiclo = 0;
            persistAssinaturas();
          } else if (['cancelled', 'paused'].includes(dados.status)) {
            assinatura.status = 'cancelada'; assinatura.canceladoEm = new Date().toISOString();
            persistAssinaturas();
          }
        }
      }
      return res.sendStatus(200);
    }
    if (tipoNotif === 'subscription_authorized_payment') {
      // A assinatura é calculada sobre o "data.id" da própria notificação (o padrão documentado
      // pelo Mercado Pago), não sobre o preapproval_id — usamos o preapproval_id só depois, pra
      // achar QUAL assinatura renovar.
      const idNotificacao = req.body?.data?.id || req.query['data.id'];
      if (!verificarAssinaturaMp(req, idNotificacao)) {
        console.error('[Webhook MP] Assinatura inválida (renovação de assinatura) — ignorada.');
        return res.sendStatus(200);
      }
      // Cada cobrança mensal aprovada renova o ciclo — zera as cortesias usadas, pra contar de novo.
      const idAssinaturaMp = req.body?.data?.preapproval_id;
      const assinatura = ASSINATURAS.find(a => a.idExternoAssinatura === idAssinaturaMp);
      if (assinatura) {
        assinatura.status = 'ativa';
        assinatura.cicloAtualInicio = new Date().toISOString();
        assinatura.cicloAtualFim = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000).toISOString();
        assinatura.cortesiasUsadasNesteCiclo = 0;
        persistAssinaturas();
      }
      return res.sendStatus(200);
    }

    // O Mercado Pago pode notificar em dois formatos diferentes:
    // novo:  type=payment  & data.id=X   (no corpo JSON ou na query)
    // antigo (IPN): topic=payment & id=X (só na query)
    const paymentId = req.body?.data?.id || req.query['data.id'] || (req.query.topic === 'payment' ? req.query.id : null);
    const isPaymentNotif = req.body?.type === 'payment' || req.query.type === 'payment' || req.query.topic === 'payment';
    if (!isPaymentNotif || !paymentId) return res.sendStatus(200);
    // Confirma que essa notificação realmente veio do Mercado Pago antes de ir buscar/confirmar
    // qualquer pagamento — sem isso, um POST forjado poderia tentar disparar a confirmação de um
    // pedido qualquer (mesmo que a confirmação real dependa de reconsultar a API, é uma camada extra).
    if (!verificarAssinaturaMp(req, paymentId)) {
      console.error('[Webhook MP] Assinatura inválida — notificação ignorada.');
      return res.sendStatus(200); // 200 pra não gerar retentativa infinita do MP, só ignora e loga
    }
    const { ped: pedidoId, recarga: recargaId } = req.query;
    if (!MP_PLATFORM_TOKEN) return res.sendStatus(200);

    const payResp = await fetch(`${MP_API}/v1/payments/${paymentId}`, { headers: { 'Authorization': `Bearer ${MP_PLATFORM_TOKEN}` } });
    const payment = await payResp.json();
    if (!payResp.ok) return res.sendStatus(200);

    // Recarga de saldo do bar — fluxo separado dos pedidos de ingresso normais
    if (recargaId) {
      const recarga = CONSUMOS_BAR.find(c => c.id === recargaId && c.tipo === 'recarga');
      if (recarga && recarga.status === 'pendente' && payment.status === 'approved') {
        recarga.status = 'pago';
        persistConsumosBar();
      }
      return res.sendStatus(200);
    }

    // Se o pedidoId não veio na URL (por algum motivo), localizamos pelo external_reference do próprio pagamento
    const pedido = PEDIDOS.find(p => p.id === (pedidoId || payment.external_reference));
    if (!pedido) {
      // Antes de desistir: esse pagamento pode ser a cobrança recorrente de uma assinatura do
      // Clube de Assinantes — a notificação nem sempre chega marcada como "subscription_authorized_
      // payment" (documentação do próprio MP mostra que às vezes vem só como "payment" comum), então
      // confirmamos pelo próprio objeto do pagamento, checando os campos onde o MP costuma indicar
      // a assinatura relacionada.
      const idAssinaturaDoPagamento = payment.preapproval_id || payment.metadata?.preapproval_id || payment.point_of_interaction?.transaction_data?.subscription_id;
      if (idAssinaturaDoPagamento) {
        const assinatura = ASSINATURAS.find(a => a.idExternoAssinatura === idAssinaturaDoPagamento);
        if (assinatura && payment.status === 'approved') {
          assinatura.status = 'ativa';
          assinatura.cicloAtualInicio = new Date().toISOString();
          assinatura.cicloAtualFim = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000).toISOString();
          assinatura.cortesiasUsadasNesteCiclo = 0;
          persistAssinaturas();
          console.log(`[Webhook MP] Assinatura ${assinatura.id} renovada via pagamento ${paymentId}.`);
        }
        return res.sendStatus(200);
      }
      console.error(`[Webhook MP] ⚠️ Pagamento ${paymentId} (status: ${payment.status}) não corresponde a nenhum pedido conhecido (ped=${pedidoId||'ausente'}, external_reference=${payment.external_reference||'ausente'}).`);
      return res.sendStatus(200);
    }

    if (payment.status === 'approved' && pedido.status !== 'pago') {
      const hostW = req.get('host'); const protoW = req.get('x-forwarded-proto') || 'https';
      // IMPORTANTE: não usamos "await" aqui de propósito. Descobrimos que gerar o PDF e enviar o
      // e-mail (dentro dessa função) pode demorar alguns segundos — tempo suficiente pro Mercado
      // Pago considerar a entrega do webhook como "falhou" por demora, mesmo o pagamento sendo
      // processado corretamente. Por isso respondemos com sucesso imediatamente, e deixamos a
      // geração do ingresso e o envio do e-mail continuarem rodando em segundo plano.
      processarPagamentoAprovado(pedido, paymentId, `${protoW}://${hostW}`)
        .then(() => console.log(`[Webhook MP] Pedido ${pedido.id} processado com sucesso em segundo plano.`))
        .catch(e => console.error(`[Webhook MP] Erro ao processar pedido ${pedido.id} em segundo plano:`, e.message));
    } else if (['rejected','cancelled'].includes(payment.status) && pedido.status === 'pendente') {
      pedido.mpPaymentId = String(paymentId);
      pedido.status = 'recusado';
      const evR = EVENTOS.find(e => e.id === pedido.eventoId);
      if (evR) liberarReservaPedido(pedido, evR);
      persistPedidos();
    } else if (['refunded','charged_back'].includes(payment.status) && pedido.status === 'pago') {
      // Estorno feito direto no site/app do Mercado Pago (não pelo botão da nossa plataforma) —
      // sem isso, o relatório de vendas ficava desatualizado, mostrando a venda como se ainda valesse.
      const ev = EVENTOS.find(e => e.id === pedido.eventoId);
      if (ev) { marcarPedidoComoReembolsado(pedido, ev); persistPedidos(); persistEventos(); console.log(`Estorno externo detectado e sincronizado — pedido ${pedido.id}, pagamento ${paymentId}`); }
    }
    res.sendStatus(200);
  } catch(e) { console.error('Erro no webhook do Mercado Pago:', e.message); res.sendStatus(200); }
});

// Webhook do Asaas — configurado uma vez direto no painel deles (Integrações > Webhooks),
// apontando pra: SEU-DOMINIO/api/asaas/webhook
app.post('/api/asaas/webhook', async (req, res) => {
  try {
    // Verifica o token de autenticação do webhook, se configurado — o Asaas envia isso no header
    // "asaas-access-token". Se ainda não configuramos ASAAS_WEBHOOK_TOKEN no servidor, seguimos sem
    // bloquear (pra não quebrar quem ainda não migrou), mas o recomendado é sempre configurar.
    if (ASAAS_WEBHOOK_TOKEN && req.headers['asaas-access-token'] !== ASAAS_WEBHOOK_TOKEN) {
      console.error('Webhook do Asaas recebido com token de autenticação inválido ou ausente.');
      return res.sendStatus(401);
    }
    const evento = req.body?.event;
    const payment = req.body?.payment;
    const checkout = req.body?.checkout;

    // Eventos de CHECKOUT (CHECKOUT_PAID, etc) — formato separado dos eventos de pagamento comuns,
    // usado quando a cobrança nasce do Asaas Checkout (nosso caso, desde a migração pro checkout
    // hospedado com opção de parcelamento).
    if (checkout && checkout.externalReference) {
      // Clube de assinantes — identificado pelo prefixo "assinatura:" no externalReference
      if (checkout.externalReference.startsWith('assinatura:')) {
        const assinaturaId = checkout.externalReference.slice('assinatura:'.length);
        const assinatura = ASSINATURAS.find(a => a.id === assinaturaId);
        if (assinatura && (evento === 'CHECKOUT_PAID' || evento === 'PAYMENT_CONFIRMED' || evento === 'PAYMENT_RECEIVED')) {
          // Toda cobrança aprovada (a primeira e cada renovação seguinte) reinicia o ciclo de
          // benefícios — zera as cortesias usadas, pra contar de novo a partir desse pagamento.
          assinatura.status = 'ativa';
          assinatura.idExternoAssinatura = payment?.subscription || assinatura.idExternoAssinatura;
          assinatura.cicloAtualInicio = new Date().toISOString();
          assinatura.cicloAtualFim = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000).toISOString();
          assinatura.cortesiasUsadasNesteCiclo = 0;
          persistAssinaturas();
        } else if (!assinatura) {
          console.error(`[Webhook Asaas] Assinatura "${assinaturaId}" não encontrada (evento: ${evento}).`);
        }
        return res.sendStatus(200);
      }
      // Recarga de saldo do bar — identificada pelo prefixo "recarga:" no externalReference
      if (checkout.externalReference.startsWith('recarga:')) {
        const recargaId = checkout.externalReference.slice('recarga:'.length);
        const recarga = CONSUMOS_BAR.find(c => c.id === recargaId && c.tipo === 'recarga');
        if (recarga && recarga.status === 'pendente' && evento === 'CHECKOUT_PAID') {
          recarga.status = 'pago';
          persistConsumosBar();
        } else if (!recarga) {
          console.error(`[Webhook Asaas] Recarga "${recargaId}" não encontrada (evento: ${evento}).`);
        }
        return res.sendStatus(200);
      }
      const pedido = PEDIDOS.find(p => p.id === checkout.externalReference);
      if (pedido) {
        if (evento === 'CHECKOUT_PAID' && pedido.status !== 'pago') {
          const proto = req.get('x-forwarded-proto') || 'https';
          // Sem "await" de propósito — ver explicação detalhada no webhook do Mercado Pago, mesma
          // causa: gerar PDF + enviar e-mail demorava o suficiente pro Asaas considerar a entrega
          // como falha, mesmo o pagamento sendo reconhecido corretamente do nosso lado.
          processarPagamentoAprovado(pedido, checkout.id, `${proto}://${req.get('host')}`)
            .then(() => console.log(`[Webhook Asaas] Pedido ${pedido.id} processado com sucesso em segundo plano (via CHECKOUT_PAID).`))
            .catch(e => console.error(`[Webhook Asaas] Erro ao processar pedido ${pedido.id} em segundo plano:`, e.message));
          console.log(`[Webhook Asaas] Pedido ${pedido.id} confirmado como pago via CHECKOUT_PAID.`);
        } else if (['CHECKOUT_CANCELED', 'CHECKOUT_EXPIRED'].includes(evento) && pedido.status === 'pendente') {
          pedido.status = 'recusado';
          const evR = EVENTOS.find(e => e.id === pedido.eventoId);
          if (evR) liberarReservaPedido(pedido, evR);
          persistPedidos();
        }
      } else {
        // Isso NUNCA deveria acontecer se o pedido foi gravado corretamente antes do comprador ser
        // redirecionado — se aparecer no log, é sinal de que o pedido se perdeu antes do webhook
        // chegar (por isso a gravação da criação do pedido virou síncrona).
        console.error(`[Webhook Asaas] ⚠️ Checkout "${checkout.externalReference}" (evento: ${evento}) não corresponde a nenhum pedido conhecido — pedido pode ter se perdido antes da confirmação.`);
      }
      return res.sendStatus(200);
    }

    if (!payment) { console.log('[Webhook Asaas] Evento recebido sem payment (evento:', evento, ') — ignorado.'); return res.sendStatus(200); }
    // Renovação de assinatura (a partir do 2º mês) — vem como pagamento normal, com o campo
    // "subscription" preenchido, sem passar de novo pelo checkout (só a primeira cobrança passa
    // pelo checkout; as seguintes o Asaas gera e cobra automaticamente).
    if (payment.subscription) {
      const assinatura = ASSINATURAS.find(a => a.idExternoAssinatura === payment.subscription);
      if (assinatura && ['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED'].includes(evento)) {
        assinatura.status = 'ativa';
        assinatura.cicloAtualInicio = new Date().toISOString();
        assinatura.cicloAtualFim = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000).toISOString();
        assinatura.cortesiasUsadasNesteCiclo = 0;
        persistAssinaturas();
      } else if (assinatura && evento === 'PAYMENT_OVERDUE') {
        assinatura.status = 'inadimplente';
        persistAssinaturas();
      }
      return res.sendStatus(200);
    }
    // Em alguns casos o Asaas manda o pagamento com "externalReference" nulo (mesmo vindo de um
    // Checkout que tinha isso preenchido) — quando isso acontece, usamos o "checkoutSession" como
    // identificador alternativo, já que é o ID do checkout que guardamos em pedido.mpPaymentId
    // enquanto o pedido ainda está pendente.
    if (payment.externalReference && payment.externalReference.startsWith('recarga:')) {
      const recargaId = payment.externalReference.slice('recarga:'.length);
      const recarga = CONSUMOS_BAR.find(c => c.id === recargaId && c.tipo === 'recarga');
      if (recarga && recarga.status === 'pendente' && ['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED'].includes(evento)) {
        recarga.status = 'pago';
        persistConsumosBar();
      }
      return res.sendStatus(200);
    }
    let pedido = payment.externalReference ? PEDIDOS.find(p => p.id === payment.externalReference) : null;
    // Corrigido: usa o campo DEDICADO (nunca sobrescrito), não mais mpPaymentId — que depois da 1ª
    // parcela confirmada já guarda o ID do pagamento real, não mais o do checkout, quebrando essa
    // comparação pras parcelas seguintes. Mantemos a comparação antiga só como respaldo, pra
    // pedidos criados antes dessa correção existir.
    if (!pedido && payment.checkoutSession) pedido = PEDIDOS.find(p => p.checkoutSessionAsaas === payment.checkoutSession || p.mpPaymentId === payment.checkoutSession);
    if (!pedido) { console.error(`[Webhook Asaas] ⚠️ Payment "${payment.id}" (externalReference: ${payment.externalReference}, checkoutSession: ${payment.checkoutSession}, evento: ${evento}) não corresponde a nenhum pedido conhecido.`); return res.sendStatus(200); }

    if (['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED'].includes(evento) && registrarTaxaAsaas(pedido, payment)) persistPedidos();
    if (['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED'].includes(evento) && pedido.status !== 'pago') {
      const proto = req.get('x-forwarded-proto') || 'https';
      processarPagamentoAprovado(pedido, payment.id, `${proto}://${req.get('host')}`)
        .then(() => console.log(`[Webhook Asaas] Pedido ${pedido.id} processado com sucesso em segundo plano (via ${evento}).`))
        .catch(e => console.error(`[Webhook Asaas] Erro ao processar pedido ${pedido.id} em segundo plano:`, e.message));
    } else if (['PAYMENT_REPROVED_BY_RISK_ANALYSIS', 'PAYMENT_CREDIT_CARD_CAPTURE_REFUSED', 'PAYMENT_DELETED'].includes(evento) && pedido.status === 'pendente') {
      pedido.mpPaymentId = String(payment.id);
      pedido.status = 'recusado';
      const evR = EVENTOS.find(e => e.id === pedido.eventoId);
      if (evR) liberarReservaPedido(pedido, evR);
      persistPedidos();
    } else if (['PAYMENT_REFUNDED', 'PAYMENT_CHARGEBACK_REQUESTED', 'PAYMENT_CHARGEBACK_DISPUTE'].includes(evento) && pedido.status === 'pago') {
      const ev = EVENTOS.find(e => e.id === pedido.eventoId);
      if (ev) { marcarPedidoComoReembolsado(pedido, ev); persistPedidos(); persistEventos(); console.log(`Estorno externo (Asaas) detectado e sincronizado — pedido ${pedido.id}, cobrança ${payment.id}`); }
    }
    res.sendStatus(200);
  } catch (e) { console.error('Erro no webhook do Asaas:', e.message); res.sendStatus(200); }
});

app.get('/api/public/pedido/:pedidoId', rateLimit(60000, 60), async (req, res) => {
  const pedido = PEDIDOS.find(p => p.id === req.params.pedidoId);
  if (!pedido) return res.status(404).json({ error: 'Pedido não encontrado.' });
  // Rede de segurança: se o webhook não chegou por algum motivo (comum em PIX, que pode demorar
  // pra confirmar), consultamos ativamente o pagamento pelo ID que já guardamos.
  if (['pendente','expirado'].includes(pedido.status) && pedido.mpPaymentId && pedido.provedorPagamento === 'asaas' && ASAAS_API_KEY) {
    try {
      // Prioridade 1: o status do próprio Checkout — sinal mais confiável (descobrimos que o filtro
      // "checkoutSession" às vezes não retorna resultado mesmo com o pagamento já confirmado do lado
      // do Asaas, mesmo aparecendo como "Pago" no painel deles).
      const consulta = await asaasFetch(`/checkouts/${pedido.mpPaymentId}`);
      if (consulta.ok && consulta.data.status === 'PAID') {
        const protoF = req.get('x-forwarded-proto') || 'https';
        await processarPagamentoAprovado(pedido, pedido.mpPaymentId, `${protoF}://${req.get('host')}`);
      } else if (consulta.ok && ['CANCELED','EXPIRED'].includes(consulta.data.status)) {
        pedido.status = 'recusado';
        const evR = EVENTOS.find(e => e.id === pedido.eventoId);
        if (evR) liberarReservaPedido(pedido, evR);
        persistPedidos();
      } else {
        // Reforço: tenta também pelo filtro antigo, caso o Checkout já não exista mais como registro ativo
        const buscaPagamento = await asaasFetch(`/payments?checkoutSession=${pedido.mpPaymentId}`);
        const pagamentoReal = (buscaPagamento.ok && buscaPagamento.data.data && buscaPagamento.data.data[0]) || null;
        if (pagamentoReal && ['CONFIRMED', 'RECEIVED'].includes(pagamentoReal.status)) {
          const protoF = req.get('x-forwarded-proto') || 'https';
          await processarPagamentoAprovado(pedido, pedido.mpPaymentId, `${protoF}://${req.get('host')}`);
        }
      }
    } catch(e) { console.error('Erro ao verificar pagamento (Asaas):', e.message); }
  } else if (['pendente','expirado'].includes(pedido.status) && pedido.mpPaymentId && pedido.provedorPagamento !== 'asaas' && MP_PLATFORM_TOKEN) {
    try {
      const payResp = await fetch(`${MP_API}/v1/payments/${pedido.mpPaymentId}`, { headers: { 'Authorization': `Bearer ${MP_PLATFORM_TOKEN}` } });
      const payData = await payResp.json();
      if (payResp.ok) {
        if (payData.status === 'approved') {
          const hostF = req.get('host'); const protoF = req.get('x-forwarded-proto') || 'https';
          await processarPagamentoAprovado(pedido, payData.id, `${protoF}://${hostF}`);
        }
        else if (['rejected','cancelled'].includes(payData.status)) {
          pedido.status = 'recusado';
          const evR = EVENTOS.find(e => e.id === pedido.eventoId);
          if (evR) liberarReservaPedido(pedido, evR);
          persistPedidos();
        }
      }
    } catch(e) { console.error('Erro ao verificar pagamento:', e.message); }
  }
  res.json({ status: pedido.status, total: pedido.total, tickets: pedido.tickets || [], comprador: { nome: pedido.comprador.nome } });
});

// Abre o ingresso como PDF dentro do navegador — mais fácil de mostrar no scanner da portaria
app.get('/api/public/pedido/:pedidoId/pdf', async (req, res) => {
  const pedido = PEDIDOS.find(p => p.id === req.params.pedidoId);
  if (!pedido) return res.status(404).send('Pedido não encontrado.');
  if (pedido.status !== 'pago') return res.status(400).send('Este pedido ainda não foi confirmado.');
  const ev = EVENTOS.find(e => e.id === pedido.eventoId);
  if (!ev) return res.status(404).send('Evento não encontrado.');
  try {
    const pdfBuffer = await gerarPdfIngressos(pedido, ev);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="ingresso-${ev.slug || 'lota'}.pdf"`);
    res.send(pdfBuffer);
  } catch (e) {
    res.status(500).send('Erro ao gerar o PDF do ingresso.');
  }
});

// ── TRANSFERIR INGRESSO ──
// Editar só o NOME de quem vai usar aquele ingresso específico — diferente de "transferir", isso
// não manda e-mail pra ninguém nem move o ingresso pra outra conta. É só pra quem comprou várias
// unidades poder indicar "esse aqui é da Maria, esse é do João", sem precisar do e-mail de cada um.
app.patch('/api/public/pedido/:pedidoId/ticket/:codigo/titular', rateLimit(60000, 20), (req, res) => {
  const pedido = PEDIDOS.find(p => p.id === req.params.pedidoId);
  if (!pedido) return res.status(404).json({ error: 'Pedido não encontrado.' });
  if (pedido.status !== 'pago') return res.status(400).json({ error: 'Este pedido ainda não foi confirmado.' });
  const ticket = (pedido.tickets || []).find(t => t.codigo === req.params.codigo);
  if (!ticket) return res.status(404).json({ error: 'Ingresso não encontrado.' });
  if (ticket.cancelado) return res.status(400).json({ error: 'Este ingresso foi cancelado.' });
  if (ticket.usado) return res.status(400).json({ error: 'Este ingresso já foi utilizado na entrada e não pode mais ser editado.' });
  const { nome } = req.body;
  const nomeLimpo = sanitize(nome || '', 100);
  if (!nomeLimpo) return res.status(400).json({ error: 'Digite o nome de quem vai usar esse ingresso.' });
  ticket.titularNome = nomeLimpo;
  persistPedidos();
  res.json({ ok: true, ticket: { codigo: ticket.codigo, titularNome: ticket.titularNome } });
});

app.post('/api/public/pedido/:pedidoId/ticket/:codigo/transferir', rateLimit(60000, 10), async (req, res) => {
  try {
    const pedido = PEDIDOS.find(p => p.id === req.params.pedidoId);
    if (!pedido) return res.status(404).json({ error: 'Pedido não encontrado.' });
    if (pedido.status !== 'pago') return res.status(400).json({ error: 'Este pedido ainda não foi confirmado.' });
    const ticket = (pedido.tickets || []).find(t => t.codigo === req.params.codigo);
    if (!ticket) return res.status(404).json({ error: 'Ingresso não encontrado.' });
    if (ticket.cancelado) return res.status(400).json({ error: 'Este ingresso foi cancelado e não pode ser transferido.' });
    if (ticket.usado) return res.status(400).json({ error: 'Este ingresso já foi utilizado na entrada e não pode mais ser transferido.' });
    const { novoNome, novoEmail } = req.body;
    const nomeLimpo = sanitize(novoNome || '', 100);
    const emailLimpo = sanitize(novoEmail || '', 150).toLowerCase();
    if (!nomeLimpo || !emailLimpo) return res.status(400).json({ error: 'Preencha nome e e-mail de quem vai receber o ingresso.' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailLimpo)) return res.status(400).json({ error: 'E-mail inválido.' });

    const nomeAntigo = ticket.titularNome || pedido.comprador?.nome || '';
    const emailAntigo = ticket.titularEmail || pedido.comprador?.email || '';
    ticket.titularNome = nomeLimpo;
    ticket.titularEmail = emailLimpo;
    persistPedidos();

    const ev = EVENTOS.find(e => e.id === pedido.eventoId);
    if (ev) {
      const proto = req.get('x-forwarded-proto') || 'https';
      const baseUrl = `${proto}://${req.get('host')}`;
      const linkPdf = `${baseUrl}/api/public/pedido/${pedido.id}/pdf`;
      // Avisa quem recebeu o ingresso
      const htmlNovo = `<div style="background:#0F0E0C;padding:32px 20px;font-family:Arial,sans-serif;color:#F0EDE8;"><div style="max-width:480px;margin:0 auto;">
        <div style="margin-bottom:20px;"><img src="${baseUrl}/logo-header.png" alt="Lota" height="28" style="vertical-align:middle;margin-right:8px"><span style="font-size:20px;font-weight:800;color:#C47B14;vertical-align:middle;">Lota</span></div>
        <p style="font-size:13px;color:#A09880;margin-bottom:6px;">${esc(nomeAntigo)} transferiu um ingresso pra você</p>
        <h2 style="font-size:20px;font-weight:800;color:#fff;margin-bottom:16px;">${esc(ev.nome)}</h2>
        <div style="border:1px solid #2A2822;border-radius:10px;padding:16px;margin-bottom:16px;background:#161410;">
          <img src="https://api.qrserver.com/v1/create-qr-code/?size=120x120&data=${encodeURIComponent(ticket.codigo)}" width="90" height="90" style="border-radius:8px;background:#fff;padding:4px" />
          <div style="font-family:monospace;font-weight:700;color:#C47B14;font-size:13px;margin-top:8px;">${ticket.codigo}</div>
        </div>
        <a href="${linkPdf}" style="display:inline-block;background:#E8961A;color:#18160F;font-weight:800;padding:12px 24px;border-radius:9px;text-decoration:none;font-size:14px;">Abrir ingresso em PDF →</a>
        <p style="font-size:11px;color:#605848;margin-top:20px;">Apresente o QR Code na entrada do evento.</p>
        </div></div>`;
      await enviarEmailGenerico(emailLimpo, `Você recebeu um ingresso — ${ev.nome}`, htmlNovo);
      // Avisa quem transferiu, confirmando
      if (emailAntigo) {
        const htmlAntigo = `<div style="background:#0F0E0C;padding:32px 20px;font-family:Arial,sans-serif;color:#F0EDE8;"><div style="max-width:480px;margin:0 auto;">
          <div style="margin-bottom:20px;"><img src="${baseUrl}/logo-header.png" alt="Lota" height="28" style="vertical-align:middle;margin-right:8px"><span style="font-size:20px;font-weight:800;color:#C47B14;vertical-align:middle;">Lota</span></div>
          <p style="font-size:14px;color:#F0EDE8;">O ingresso <strong style="color:#E8961A">${ticket.codigo}</strong> pra <strong>${esc(ev.nome)}</strong> foi transferido pra ${esc(nomeLimpo)} (${esc(emailLimpo)}) com sucesso.</p>
          <p style="font-size:11px;color:#605848;margin-top:16px;">Se você não fez essa transferência, entre em contato com o suporte imediatamente.</p>
          </div></div>`;
        await enviarEmailGenerico(emailAntigo, `Ingresso transferido — ${ev.nome}`, htmlAntigo);
      }
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Rota pública amigável /e/:slug e /o/:slug
app.get('/e/:slug', (req, res) => {
  const p = path.join(PUBLIC_DIR, 'evento.html');
  if (!fs.existsSync(p)) return res.status(404).send('Não encontrado.');
  try {
    const ref = db.ticketSlugs[req.params.slug];
    const ev = ref ? EVENTOS.find(e => e.id === ref.eventoId) : null;
    let html = fs.readFileSync(p, 'utf8');
    if (ev && ev.status === 'publicado') {
      const proto = req.get('x-forwarded-proto') || 'https';
      const baseUrl = `${proto}://${req.get('host')}`;
      const pageUrl = `${baseUrl}/e/${ev.slug}`;
      const imageUrl = ev.imagemCapa ? `${baseUrl}/api/public/eventos/${ev.slug}/imagem` : `${baseUrl}/favicon.png`;
      const descricaoLimpa = truncarPalavraCompleta(ev.descricao || `Ingressos para ${ev.nome}`, 200).replace(/\n/g, ' ');
      const dataFormatada = ev.dataEvento ? parseDataLocal(ev.dataEvento).toLocaleDateString('pt-BR') : '';
      const tituloOg = `${ev.nome}${dataFormatada ? ' — ' + dataFormatada : ''}`;
      // Dados estruturados (Schema.org Event) — ajuda o Google a entender que essa página é um
      // evento de verdade (com data, local e preço), podendo exibir isso de forma destacada na
      // busca, inclusive na aba "Eventos" do Google, não só como um link comum.
      const menorPreco = ev.lotes && ev.lotes.length ? Math.min(...ev.lotes.filter(l => l.ativo).map(l => l.preco)) : 0;
      const dataISO = ev.dataEvento ? `${ev.dataEvento}${ev.horaEvento ? 'T' + ev.horaEvento : 'T00:00'}:00-03:00` : undefined;
      const organizadorEv = db.users.find(u => u.id === ev.organizadorId);
      const schemaEvento = {
        '@context': 'https://schema.org', '@type': 'Event',
        name: ev.nome, description: descricaoLimpa, image: [imageUrl],
        startDate: dataISO, eventStatus: 'https://schema.org/EventScheduled',
        eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
        location: { '@type': 'Place', name: ev.local || ev.nome, address: { '@type': 'PostalAddress', addressLocality: ev.cidade || '', addressCountry: 'BR' } },
        offers: { '@type': 'Offer', url: pageUrl, price: menorPreco, priceCurrency: 'BRL', availability: 'https://schema.org/InStock', validFrom: ev.createdAt },
        organizer: organizadorEv ? { '@type': 'Organization', name: organizadorEv.nomePublico || organizadorEv.nome } : undefined
      };
      const metaTags = `
    <meta property="og:type" content="website">
    <meta property="og:title" content="${esc(tituloOg)}">
    <meta property="og:description" content="${esc(descricaoLimpa)}">
    <meta property="og:image" content="${imageUrl}">
    <meta property="og:url" content="${pageUrl}">
    <meta property="og:site_name" content="Lota">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${esc(tituloOg)}">
    <meta name="twitter:description" content="${esc(descricaoLimpa)}">
    <meta name="twitter:image" content="${imageUrl}">
    <title>${esc(ev.nome)} — Lota</title>
    <script type="application/ld+json">${JSON.stringify(schemaEvento)}</script>`;
      // Substitui o <title> estático da página pelas tags dinâmicas (incluindo um novo <title>)
      html = html.replace(/<title>.*?<\/title>/i, metaTags);
    }
    res.send(html);
  } catch (e) {
    res.sendFile(p);
  }
});
app.get('/api/public/organizadores/:slug/imagem', (req, res) => {
  const user = db.users.find(u => u.organizadorSlug === req.params.slug);
  const img = user?.bannerUrl || user?.avatarUrl;
  if (!user || !img || !img.startsWith('data:image/')) return res.status(404).send('Sem imagem.');
  const match = img.match(/^data:(image\/\w+);base64,(.+)$/);
  if (!match) return res.status(404).send('Formato inválido.');
  const [, mime, base64Data] = match;
  res.setHeader('Content-Type', mime);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.send(Buffer.from(base64Data, 'base64'));
});

app.get('/o/:slug', (req, res) => {
  const p = path.join(PUBLIC_DIR, 'organizador.html');
  if (!fs.existsSync(p)) return res.status(404).send('Não encontrado.');
  try {
    const user = db.users.find(u => u.organizadorSlug === req.params.slug);
    let html = fs.readFileSync(p, 'utf8');
    if (user) {
      const proto = req.get('x-forwarded-proto') || 'https';
      const baseUrl = `${proto}://${req.get('host')}`;
      const nomeExibicao = user.nomePublico || user.nome;
      const imageUrl = (user.bannerUrl || user.avatarUrl) ? `${baseUrl}/api/public/organizadores/${user.organizadorSlug}/imagem` : `${baseUrl}/favicon.png`;
      const bioLimpa = truncarPalavraCompleta(user.bio || `Confira os eventos de ${nomeExibicao} na Lota`, 200).replace(/\n/g, ' ');
      const metaTags = `
    <meta property="og:type" content="profile">
    <meta property="og:title" content="${esc(nomeExibicao)}">
    <meta property="og:description" content="${esc(bioLimpa)}">
    <meta property="og:image" content="${imageUrl}">
    <meta property="og:url" content="${baseUrl}/o/${user.organizadorSlug}">
    <meta property="og:site_name" content="Lota">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${esc(nomeExibicao)}">
    <meta name="twitter:description" content="${esc(bioLimpa)}">
    <meta name="twitter:image" content="${imageUrl}">
    <title>${esc(nomeExibicao)} — Lota</title>`;
      html = html.replace(/<title>.*?<\/title>/i, metaTags);
    }
    res.send(html);
  } catch (e) {
    res.sendFile(p);
  }
});

// ── Páginas de cidade e categoria (SEO) — servem a home com meta tags específicas e já filtrada ──
function renderPaginaFiltrada(req, res, tipo, nomeReal, valorParaUrl) {
  const p = path.join(PUBLIC_DIR, 'index.html');
  if (!fs.existsSync(p)) return res.status(404).send('Não encontrado.');
  const proto = req.get('x-forwarded-proto') || 'https';
  const baseUrl = `${proto}://${req.get('host')}`;
  const tituloOg = tipo === 'cidade' ? `Eventos em ${nomeReal}` : `Eventos de ${nomeReal}`;
  const descricaoOg = tipo === 'cidade'
    ? `Confira os próximos eventos, shows e ingressos em ${nomeReal}. Compre com segurança pela Lota.`
    : `Encontre eventos de ${nomeReal.toLowerCase()} com ingressos disponíveis. Compre com segurança pela Lota.`;
  let html = fs.readFileSync(p, 'utf8');
  const metaTags = `
    <meta property="og:type" content="website">
    <meta property="og:title" content="${esc(tituloOg)}">
    <meta property="og:description" content="${esc(descricaoOg)}">
    <meta property="og:url" content="${baseUrl}${req.originalUrl}">
    <meta property="og:site_name" content="Lota">
    <title>${esc(tituloOg)} — Lota</title>`;
  html = html.replace(/<title>.*?<\/title>/i, metaTags);
  // Em vez de redirecionar via JS (o que causaria um recarregamento visível), injetamos o valor
  // direto numa variável global — o script da home já lê isso na inicialização, sem piscar a tela.
  html = html.replace('<script>', `<script>window.SEO_FILTRO_PRESET={tipo:${JSON.stringify(tipo)},valor:${JSON.stringify(nomeReal)}};</script>\n<script>`);
  res.send(html);
}
app.get('/eventos/cidade/:slug', (req, res) => {
  const eventosPublicados = EVENTOS.filter(e => e.status === 'publicado');
  const cidadeReal = eventosPublicados.map(e => e.cidade).find(c => c && slugify(c) === req.params.slug);
  if (!cidadeReal) return res.redirect('/');
  renderPaginaFiltrada(req, res, 'cidade', cidadeReal);
});
app.get('/eventos/categoria/:slug', (req, res) => {
  const eventosPublicados = EVENTOS.filter(e => e.status === 'publicado');
  const categoriaReal = eventosPublicados.map(e => e.categoria).find(c => c && slugify(c) === req.params.slug);
  if (!categoriaReal) return res.redirect('/');
  renderPaginaFiltrada(req, res, 'categoria', categoriaReal);
});

// ════════════════════════════════════════════════════════
// ADMIN (plataforma)
// ════════════════════════════════════════════════════════
app.get('/api/admin/marketplace-fee', auth, adminOnly, (req, res) => res.json({ feePercent: db.marketplaceFeePercent }));
app.patch('/api/admin/marketplace-fee', auth, adminOnly, (req, res) => {
  const v = parseFloat(req.body.feePercent);
  if (isNaN(v) || v < 0 || v > 50) return res.status(400).json({ error: 'Valor inválido (0-50%).' });
  const valorAnterior = db.marketplaceFeePercent;
  db.marketplaceFeePercent = v; saveDB(db);
  registrarAuditoria(req.user, 'alterou_comissao', { de: valorAnterior, para: v });
  res.json({ ok: true, feePercent: v });
});
app.get('/api/admin/provedor-pagamento', auth, adminOnly, (req, res) => res.json({
  provedor: db.provedorPagamento,
  mercadopagoConfigurado: !!MP_PLATFORM_TOKEN, asaasConfigurado: !!ASAAS_API_KEY
}));
app.patch('/api/admin/provedor-pagamento', auth, adminOnly, (req, res) => {
  const { provedor } = req.body;
  if (!['mercadopago', 'asaas'].includes(provedor)) return res.status(400).json({ error: 'Provedor inválido.' });
  if (provedor === 'mercadopago' && !MP_PLATFORM_TOKEN) return res.status(400).json({ error: 'MP_ACCESS_TOKEN não está configurado no servidor.' });
  if (provedor === 'asaas' && !ASAAS_API_KEY) return res.status(400).json({ error: 'ASAAS_API_KEY não está configurado no servidor.' });
  const anterior = db.provedorPagamento;
  db.provedorPagamento = provedor; saveDB(db);
  registrarAuditoria(req.user, 'trocou_provedor_pagamento', { de: anterior, para: provedor });
  res.json({ ok: true, provedor });
});

app.get('/api/admin/usuarios', auth, adminOnly, (req, res) => res.json({ usuarios: db.users.map(safe) }));

app.patch('/api/admin/usuarios/:id/ativo', auth, adminOnly, (req, res) => {
  const user = db.users.find(u => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: 'Usuário não encontrado.' });
  if (user.isAdmin) return res.status(400).json({ error: 'Não é possível desativar uma conta de administrador.' });
  user.ativo = !!req.body.ativo;
  saveDB(db);
  registrarAuditoria(req.user, user.ativo ? 'reativou_usuario' : 'desativou_usuario', { userId: user.id, userNome: user.nome, userEmail: user.email });
  res.json({ ok: true, usuario: safe(user) });
});

app.patch('/api/admin/usuarios/:id/verificado', auth, adminOnly, (req, res) => {
  const user = db.users.find(u => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: 'Usuário não encontrado.' });
  if (!user.isOrganizador) return res.status(400).json({ error: 'Somente produtores podem ser verificados.' });
  user.verificado = !!req.body.verificado;
  saveDB(db);
  res.json({ ok: true, usuario: safe(user) });
});

// Libera/revoga a possibilidade de solicitar antecipação de recebíveis — só produtores com
// contrato ativo com a Lota devem ter isso habilitado. Decisão manual do admin, produtor nenhum
// consegue ativar isso sozinho.
app.patch('/api/admin/usuarios/:id/pode-antecipar', auth, adminOnly, (req, res) => {
  const user = db.users.find(u => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: 'Usuário não encontrado.' });
  if (!user.isOrganizador) return res.status(400).json({ error: 'Somente produtores podem ter essa permissão.' });
  user.podeAntecipar = !!req.body.podeAntecipar;
  saveDB(db);
  registrarAuditoria(req.user, 'alterou_permissao_antecipacao', { produtorId: user.id, podeAntecipar: user.podeAntecipar });
  res.json({ ok: true, usuario: safe(user) });
});

// ── VISÃO GERAL ──
app.get('/api/admin/overview', auth, adminOnly, (req, res) => {
  const totalUsuarios = db.users.length;
  const totalProdutores = db.users.filter(u => u.isOrganizador && !u.isAdmin).length;
  const totalClientes = db.users.filter(u => !u.isOrganizador && !u.isAdmin).length;
  const eventosPublicados = EVENTOS.filter(e => e.status === 'publicado').length;
  const pedidosPagos = PEDIDOS.filter(p => p.status === 'pago');
  const receitaTotal = pedidosPagos.reduce((s, p) => s + valorProdutorPedido(p), 0); // volume = valor dos ingressos
  const comissaoTotal = pedidosPagos.reduce((s, p) => s + ((p.taxaAdministrativa !== undefined ? p.taxaAdministrativa : (p.marketplaceFee || 0))), 0);
  const produtoresComPix = db.users.filter(u => u.isOrganizador && u.pagamentoInfo?.chavePix).length;
  const adiantamentosPendentes = ADIANTAMENTOS.filter(a => a.status === 'pendente').length;
  res.json({
    totalUsuarios, totalProdutores, totalClientes,
    totalEventos: EVENTOS.length, eventosPublicados,
    totalPedidosPagos: pedidosPagos.length, receitaTotal, comissaoTotal,
    produtoresComPix, adiantamentosPendentes, feePercent: db.marketplaceFeePercent
  });
});

// ── Visão detalhada por produtor — cada produtor com seus eventos, vendas por período, ticket
// médio e comissão. Usado na Visão Geral reorganizada, agrupando tudo por produtor em vez de uma
// lista solta de eventos ou usuários.
app.get('/api/admin/produtores-detalhado', auth, adminOnly, (req, res) => {
  const agora = Date.now();
  const limiteDiario = agora - 24 * 60 * 60 * 1000;
  const limiteSemanal = agora - 7 * 24 * 60 * 60 * 1000;
  const limiteSemestral = agora - 182 * 24 * 60 * 60 * 1000; // ~6 meses

  const calcularJanela = (pedidosPagos, limiteMs) => {
    const doPeriodo = pedidosPagos.filter(p => new Date(p.pagoEm || p.createdAt).getTime() >= limiteMs);
    const ingressos = doPeriodo.reduce((s, p) => s + (p.tickets?.length || 0), 0);
    const valorVendido = doPeriodo.reduce((s, p) => s + (p.valorIngressos !== undefined ? p.valorIngressos : p.total), 0);
    const comissao = doPeriodo.reduce((s, p) => s + (p.taxaAdministrativa !== undefined ? p.taxaAdministrativa : (p.marketplaceFee || 0)), 0);
    return { ingressos, valorVendido: Math.round(valorVendido * 100) / 100, comissao: Math.round(comissao * 100) / 100 };
  };

  const produtores = db.users.filter(u => u.isOrganizador && !u.isAdmin);
  const resultado = produtores.map(produtor => {
    const eventosDoProdutor = EVENTOS.filter(e => e.organizadorId === produtor.id);
    const eventosDetalhados = eventosDoProdutor.map(ev => {
      const pedidosPagos = PEDIDOS.filter(p => p.eventoId === ev.id && p.status === 'pago');
      const totalIngressos = pedidosPagos.reduce((s, p) => s + (p.tickets?.length || 0), 0);
      const totalVendido = pedidosPagos.reduce((s, p) => s + (p.valorIngressos !== undefined ? p.valorIngressos : p.total), 0);
      const totalComissao = pedidosPagos.reduce((s, p) => s + (p.taxaAdministrativa !== undefined ? p.taxaAdministrativa : (p.marketplaceFee || 0)), 0);
      return {
        eventoId: ev.id, eventoNome: ev.nome, status: ev.status,
        diario: calcularJanela(pedidosPagos, limiteDiario),
        semanal: calcularJanela(pedidosPagos, limiteSemanal),
        semestral: calcularJanela(pedidosPagos, limiteSemestral),
        totalIngressos, totalVendido: Math.round(totalVendido * 100) / 100,
        totalComissao: Math.round(totalComissao * 100) / 100,
        valorMedioIngresso: totalIngressos > 0 ? Math.round((totalVendido / totalIngressos) * 100) / 100 : 0
      };
    }).sort((a, b) => b.totalVendido - a.totalVendido);

    const totalVendidoProdutor = eventosDetalhados.reduce((s, e) => s + e.totalVendido, 0);
    const totalComissaoProdutor = eventosDetalhados.reduce((s, e) => s + e.totalComissao, 0);
    const totalIngressosProdutor = eventosDetalhados.reduce((s, e) => s + e.totalIngressos, 0);
    return {
      produtorId: produtor.id, produtorNome: produtor.nomePublico || produtor.nome, produtorEmail: produtor.email,
      eventos: eventosDetalhados,
      totalVendidoProdutor: Math.round(totalVendidoProdutor * 100) / 100,
      totalComissaoProdutor: Math.round(totalComissaoProdutor * 100) / 100,
      totalIngressosProdutor,
      valorMedioIngressoProdutor: totalIngressosProdutor > 0 ? Math.round((totalVendidoProdutor / totalIngressosProdutor) * 100) / 100 : 0
    };
  }).sort((a, b) => b.totalVendidoProdutor - a.totalVendidoProdutor); // do que mais vende pro que menos vende

  const totalGeralVendido = Math.round(resultado.reduce((s, p) => s + p.totalVendidoProdutor, 0) * 100) / 100;
  const totalGeralComissao = Math.round(resultado.reduce((s, p) => s + p.totalComissaoProdutor, 0) * 100) / 100;

  res.json({ produtores: resultado, totalGeralVendido, totalGeralComissao });
});

// ── EVENTOS — lista e detalhe completo (visão de administrador) ──
app.get('/api/admin/eventos', auth, adminOnly, (req, res) => {
  const lista = EVENTOS.map(ev => {
    const organizador = db.users.find(u => u.id === ev.organizadorId);
    const pedidosPagos = PEDIDOS.filter(p => p.eventoId === ev.id && p.status === 'pago');
    const receita = pedidosPagos.reduce((s, p) => s + valorProdutorPedido(p), 0); // volume = valor dos ingressos
    const comissao = pedidosPagos.reduce((s, p) => s + ((p.taxaAdministrativa !== undefined ? p.taxaAdministrativa : (p.marketplaceFee || 0))), 0);
    const ingressos = pedidosPagos.reduce((s, p) => s + (p.tickets || []).length, 0);
    return {
      id: ev.id, nome: ev.nome, slug: ev.slug, status: ev.status, dataEvento: ev.dataEvento,
      cidade: ev.cidade, categoria: ev.categoria,
      organizadorNome: organizador?.nomePublico || organizador?.nome || '—',
      organizadorEmail: organizador?.email || '—',
      receita, comissao, ingressos, totalPedidos: pedidosPagos.length, createdAt: ev.createdAt, destaque: !!ev.destaque
    };
  }).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json({ eventos: lista });
});

// Marca/desmarca um evento como "destaque" — aparece na seção de destaques da home, escolhida
// manualmente pelo admin (diferente da seção "mais vistos", que é automática).
app.patch('/api/admin/eventos/:id/destaque', auth, adminOnly, (req, res) => {
  const ev = EVENTOS.find(e => e.id === req.params.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  ev.destaque = !!req.body.destaque;
  persistEventos();
  res.json({ ok: true, destaque: ev.destaque });
});

app.get('/api/admin/eventos/:id', auth, adminOnly, (req, res) => {
  const ev = EVENTOS.find(e => e.id === req.params.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const organizador = db.users.find(u => u.id === ev.organizadorId);
  const pedidos = PEDIDOS.filter(p => p.eventoId === ev.id);
  res.json({ evento: ev, organizador: organizador ? { nome: organizador.nomePublico || organizador.nome, email: organizador.email } : null, pedidos });
});

// ── RECUPERAÇÃO MANUAL DE PEDIDO (para casos de perda de dados) ──
// Recria um pedido "do zero" a partir de informações que o admin já confirmou existirem de verdade
// (ex: o pagamento aparece no extrato do Mercado Pago/Asaas, mas sumiu do nosso banco). Gera os
// ingressos e reenvia o e-mail de confirmação normalmente, como se a compra tivesse acabado de ser paga.
// Reenvio manual do e-mail com o ingresso (PDF) — útil quando o comprador avisa que não recebeu.
app.post('/api/admin/eventos/:id/pedidos/:pedidoId/reenviar-email', auth, adminOnly, async (req, res) => {
  const ev = EVENTOS.find(e => e.id === req.params.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const pedido = PEDIDOS.find(p => p.id === req.params.pedidoId && p.eventoId === ev.id);
  if (!pedido) return res.status(404).json({ error: 'Pedido não encontrado.' });
  if (pedido.status !== 'pago') return res.status(400).json({ error: 'Só é possível reenviar o e-mail de pedidos pagos.' });
  const proto = req.get('x-forwarded-proto') || 'https';
  const baseUrl = `${proto}://${req.get('host')}`;
  const enviado = await enviarEmailIngressos(pedido, ev, baseUrl);
  pedido.emailEnviado = enviado;
  persistPedidos();
  if (!enviado) return res.status(500).json({ error: 'Não conseguimos enviar o e-mail agora. Confira os logs do servidor pra mais detalhes, ou baixe o PDF direto pela lista de pedidos.' });
  res.json({ ok: true });
});

// Corrige os dados do comprador de um pedido já existente — útil quando algo foi digitado errado
// (na compra normal, ou numa recuperação manual). Não mexe em itens/valores, só nos dados de contato.
app.patch('/api/admin/eventos/:id/pedidos/:pedidoId', auth, adminOnly, async (req, res) => {
  const ev = EVENTOS.find(e => e.id === req.params.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const pedido = PEDIDOS.find(p => p.id === req.params.pedidoId && p.eventoId === ev.id);
  if (!pedido) return res.status(404).json({ error: 'Pedido não encontrado.' });
  const { nome, email, telefone, cpf, mpPaymentId } = req.body;
  const nomeLimpo = sanitize(nome || '', 100);
  const emailLimpo = sanitize(email || '', 150).toLowerCase();
  if (!nomeLimpo || !emailLimpo) return res.status(400).json({ error: 'Nome e e-mail são obrigatórios.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailLimpo)) return res.status(400).json({ error: 'E-mail inválido.' });
  const emailAntigo = (pedido.comprador?.email || '').toLowerCase();
  pedido.comprador = {
    nome: nomeLimpo, email: emailLimpo,
    telefone: sanitize(telefone || '', 30), cpf: sanitize(cpf || '', 20).replace(/[^\d]/g, '')
  };
  // Os tickets guardam o nome/e-mail de quem recebe individualmente (pode ter sido transferido pra
  // outra pessoa depois da compra) — só atualizamos o titular dos ingressos que ainda pertencem ao
  // comprador original, sem sobrescrever quem já recebeu por transferência.
  (pedido.tickets || []).forEach(t => {
    if ((t.titularEmail || '').toLowerCase() === emailAntigo) { t.titularNome = nomeLimpo; t.titularEmail = emailLimpo; }
  });
  if (mpPaymentId !== undefined) pedido.mpPaymentId = mpPaymentId || pedido.mpPaymentId;
  persistPedidos();
  registrarAuditoria(req.user, 'editou_dados_pedido', { pedidoId: pedido.id, eventoId: ev.id, emailAnterior: emailAntigo, emailNovo: emailLimpo });
  res.json({ ok: true });
});

// Exclui um pedido definitivamente — útil pra corrigir um pedido criado a mais por engano (ex: na
// recuperação manual) ou pra limpar a lista de pedidos recusados/expirados que não interessam mais.
// Libera qualquer vaga/assento que ainda estivesse reservado em nome desse pedido antes de apagar.
app.delete('/api/admin/eventos/:id/pedidos/:pedidoId', auth, adminOnly, async (req, res) => {
  const ev = EVENTOS.find(e => e.id === req.params.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const pedido = PEDIDOS.find(p => p.id === req.params.pedidoId && p.eventoId === ev.id);
  if (!pedido) return res.status(404).json({ error: 'Pedido não encontrado.' });
  if (pedido.status === 'pago' && !req.body.confirmarExclusaoPago) {
    return res.status(400).json({ error: 'Esse pedido está pago — confirme novamente se realmente quer excluir (isso não estorna o pagamento, só remove o registro daqui).', precisaConfirmar: true });
  }
  if (pedido.status !== 'reembolsado') liberarReservaPedido(pedido, ev);
  const idx = PEDIDOS.indexOf(pedido);
  PEDIDOS.splice(idx, 1);
  persistPedidos();
  registrarAuditoria(req.user, 'excluiu_pedido', { pedidoId: pedido.id, eventoId: ev.id, statusAnterior: pedido.status, compradorEmail: pedido.comprador?.email });
  res.json({ ok: true });
});

// Tenta vincular um pedido (que ainda não tem compradorUserId) a uma conta existente, procurando
// por e-mail — útil no admin pra diagnosticar/corrigir na hora por que um pedido não aparece em
// "Meus Ingressos" do cliente (só aparece se estiver vinculado, ou se o e-mail bater exatamente).
app.post('/api/admin/pedidos/:pedidoId/vincular-conta', auth, adminOnly, (req, res) => {
  const pedido = PEDIDOS.find(p => p.id === req.params.pedidoId);
  if (!pedido) return res.status(404).json({ error: 'Pedido não encontrado.' });
  const emailPedido = (pedido.comprador?.email || '').toLowerCase();
  if (!emailPedido) return res.status(400).json({ error: 'Esse pedido não tem e-mail cadastrado.' });
  const conta = db.users.find(u => u.email.toLowerCase() === emailPedido);
  if (!conta) return res.json({ vinculado: false });
  pedido.compradorUserId = conta.id;
  persistPedidos();
  registrarAuditoria(req.user, 'vinculou_pedido_manualmente', { pedidoId: pedido.id, contaId: conta.id, contaEmail: conta.email });
  res.json({ vinculado: true, contaEmail: conta.email });
});

// Gera uma cortesia direto no painel do produtor — sem o convidado precisar passar pelo checkout.
// Só funciona com lotes marcados como cortesia (preço R$0) — por segurança, nunca aceita gerar
// "de graça" um lote que na verdade é pago, mesmo que o produtor tente forçar isso na requisição.
app.post('/api/eventos/:id/gerar-cortesia', auth, async (req, res) => {
  const ev = eventoDoUsuario(req.params.id, req.user.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const { loteId, nome, email, quantidade, nomesAdicionais } = req.body;
  const nomeLimpo = sanitize(nome || '', 100);
  const emailLimpo = sanitize(email || '', 150).toLowerCase();
  const qtd = Math.max(1, Math.min(200, parseInt(quantidade) || 1)); // limite de 200 por leva, só por segurança
  if (!nomeLimpo || !emailLimpo) return res.status(400).json({ error: 'Nome e e-mail do convidado são obrigatórios.' });
  const lote = ev.lotes.find(l => l.id === loteId);
  if (!lote) return res.status(400).json({ error: 'Lote não encontrado.' });
  if (!lote.cortesia) return res.status(400).json({ error: `"${lote.nome}" não é um lote de cortesia. Crie um lote marcado como cortesia na aba Lotes primeiro.` });
  const pessoasUnidade = pessoasPorUnidadeLote(lote.nome);
  const totalPessoas = qtd * pessoasUnidade;
  if (lote.vendidos + totalPessoas > lote.qtdTotal) return res.status(400).json({ error: `Esse lote de cortesia só tem ${lote.qtdTotal - lote.vendidos} vaga(s) disponível(is), e você pediu ${totalPessoas}.` });
  // Nomes individuais pra cada ingresso extra (o primeiro sempre usa o nome do convidado principal)
  // — mesmo esquema já usado pra ingresso Duplo/Quádruplo, só que aqui é opcional.
  const nomesLimpos = Array.isArray(nomesAdicionais) ? nomesAdicionais.slice(0, totalPessoas - 1).map(n => sanitize(n || '', 100)) : [];

  const pedido = {
    id: uuidv4(), eventoId: ev.id, status: 'pago', pagoEm: new Date().toISOString(),
    comprador: { nome: nomeLimpo, email: emailLimpo, telefone: '', cpf: '' },
    compradorUserId: (db.users.find(u => u.email.toLowerCase() === emailLimpo)?.id) || null,
    provedorPagamento: 'cortesia',
    itens: [{ loteId: lote.id, qtd, precoUnit: 0, loteNome: lote.nome, nomesAdicionais: nomesLimpos }],
    subtotal: 0, desconto: 0, valorIngressos: 0, taxaAdministrativa: 0, creditoAplicado: 0, total: 0,
    cupomUsado: null, promoterRef: null,
    mpPaymentId: 'CORTESIA', tickets: [], createdAt: new Date().toISOString(),
    geradoPeloProdutor: true
  };
  lote.vendidos = (lote.vendidos || 0) + totalPessoas;
  gerarTicketsEAtualizar(ev, pedido, null, null);
  PEDIDOS.push(pedido);
  persistPedidos(); persistEventos();

  const proto = req.get('x-forwarded-proto') || 'https';
  const baseUrl = `${proto}://${req.get('host')}`;
  enviarEmailIngressos(pedido, ev, baseUrl).catch(e => console.error('Erro ao enviar e-mail da cortesia gerada:', e.message));

  registrarAuditoria(req.user, 'gerou_cortesia', { pedidoId: pedido.id, eventoId: ev.id, loteNome: lote.nome, convidadoEmail: emailLimpo });
  res.status(201).json({ ok: true, pedidoId: pedido.id });
});


app.post('/api/admin/eventos/:id/recuperar-pedido', auth, adminOnly, async (req, res) => {
  const ev = EVENTOS.find(e => e.id === req.params.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const { nome, email, telefone, cpf, itens, mpPaymentId, valorPago, provedorPagamento } = req.body;
  const nomeLimpo = sanitize(nome || '', 100);
  const emailLimpo = sanitize(email || '', 150).toLowerCase();
  const cpfLimpo = sanitize(cpf || '', 20).replace(/[^\d]/g, '');
  if (!nomeLimpo || !emailLimpo) return res.status(400).json({ error: 'Nome e e-mail são obrigatórios.' });
  if (!Array.isArray(itens) || !itens.length) return res.status(400).json({ error: 'Selecione ao menos um item (lote e quantidade).' });

  const itensDetalhados = [];
  let subtotal = 0;
  for (const it of itens) {
    const lote = ev.lotes.find(l => l.id === it.loteId);
    if (!lote) return res.status(400).json({ error: 'Lote não encontrado: ' + it.loteId });
    const qtd = it.assento ? 1 : Math.max(1, parseInt(it.qtd) || 1);
    itensDetalhados.push({ loteId: lote.id, qtd, precoUnit: lote.preco, loteNome: lote.nome, assento: it.assento || undefined });
    subtotal += lote.preco * qtd;
  }
  const valorIngressos = subtotal;
  const feePercent = db.marketplaceFeePercent || 10;
  const taxaAdministrativa = Math.round(valorIngressos * (feePercent / 100) * 100) / 100;
  const total = valorPago !== undefined && valorPago !== '' ? Number(valorPago) : Math.round((valorIngressos + taxaAdministrativa) * 100) / 100;

  const pedido = {
    id: uuidv4(), eventoId: ev.id, status: 'pago', pagoEm: new Date().toISOString(),
    comprador: { nome: nomeLimpo, email: emailLimpo, telefone: sanitize(telefone || '', 30), cpf: cpfLimpo },
    // Como o login já é obrigatório pra comprar, o cliente quase sempre já tem uma conta com esse
    // e-mail — vinculamos automaticamente, senão o ingresso recuperado nunca aparece em "Meus
    // Ingressos" (só chegaria por e-mail, que era exatamente o problema que estávamos corrigindo).
    compradorUserId: (db.users.find(u => u.email.toLowerCase() === emailLimpo)?.id) || null,
    provedorPagamento: provedorPagamento || 'mercadopago',
    itens: itensDetalhados, subtotal, desconto: 0, valorIngressos, taxaAdministrativa, creditoAplicado: 0, total,
    cupomUsado: null, promoterRef: null,
    mpPaymentId: mpPaymentId || 'RECUPERADO_MANUALMENTE', tickets: [], createdAt: new Date().toISOString(),
    recuperadoManualmente: true
  };

  // Reserva as vagas/assentos normalmente, como qualquer venda real
  for (const it of itensDetalhados) {
    const lote = ev.lotes.find(l => l.id === it.loteId);
    if (lote && !it.assento) lote.vendidos = (lote.vendidos || 0) + it.qtd * pessoasPorUnidadeLote(lote.nome);
    if (it.assento) { if (!ev.assentosOcupados) ev.assentosOcupados = []; ev.assentosOcupados.push(it.assento); }
  }
  gerarTicketsEAtualizar(ev, pedido, null, null);
  PEDIDOS.push(pedido);
  persistPedidos(); persistEventos();

  const proto = req.get('x-forwarded-proto') || 'https';
  const baseUrl = `${proto}://${req.get('host')}`;
  try { await enviarEmailIngressos(pedido, ev, baseUrl); } catch (e) { console.error('Erro ao reenviar e-mail do pedido recuperado:', e.message); }

  registrarAuditoria(req.user, 'recuperou_pedido_manualmente', { pedidoId: pedido.id, eventoId: ev.id, compradorEmail: pedido.comprador?.email, valor: pedido.total });
  res.json({ ok: true, pedidoId: pedido.id, ticketsGerados: pedido.tickets.length });
});

// ── STATUS DO ENVIO DE E-MAIL (admin) ────────────────────────────────────────
// Mostra o que o servidor viu nas últimas tentativas de envio e traduz o motivo das falhas — é onde
// aparece, por exemplo, "limite diário do plano gratuito do Resend atingido". (O registro fica em
// memória: zera quando o servidor reinicia/redeploya. Entrega/rejeição final do e-mail só o painel do
// próprio Resend mostra, na aba Emails.)
function explicarFalhaEmail(f) {
  if (!f) return null;
  const t = `${f.tipo} ${f.mensagem}`.toLowerCase();
  if (/daily_quota|monthly_quota|quota/.test(t)) return 'Limite de envios do plano do Resend atingido (plano gratuito = 100 e-mails por dia e 3.000 por mês). Enquanto isso, NENHUM e-mail sai (cadastro, ingressos...). Solução: fazer upgrade do plano no Resend (resend.com/settings/billing).';
  if (/testing emails to your own|verify a domain|resend\.dev/.test(t)) return 'O Resend está recusando porque o remetente é o de teste ou o domínio não está verificado. Verifique o domínio em resend.com/domains e configure RESEND_FROM_EMAIL com um endereço dele.';
  if (f.status === 401 || /api key|unauthorized|restricted/.test(t)) return 'Chave do Resend (RESEND_API_KEY) inválida ou sem permissão de envio.';
  if (f.status === 429) return 'Muitos envios ao mesmo tempo (limite de 5 por segundo no Resend). O sistema já tenta de novo sozinho; se persistir, é pico de uso.';
  if (f.status === 422 || /validation|invalid/.test(t)) return 'O Resend recusou os dados do e-mail (endereço do destinatário inválido, por exemplo).';
  if (f.tipo === 'rede') return 'Não conseguiu se conectar ao Resend (rede/timeout).';
  return 'Falha não classificada — veja a mensagem original abaixo e os logs do Resend.';
}
app.get('/api/admin/email-status', auth, adminOnly, (req, res) => {
  const limite = Date.now() - 24 * 60 * 60 * 1000;
  const ultimas24h = ESTADO_EMAIL.historico.filter(h => new Date(h.em).getTime() >= limite);
  res.json({
    configurado: !!RESEND_API_KEY, remetente: RESEND_FROM, remetenteDeTeste: REMETENTE_DE_TESTE,
    desdeInicioDoServidor: { enviadosOk: ESTADO_EMAIL.enviadosOk, falhas: ESTADO_EMAIL.falhas },
    ultimas24h: { ok: ultimas24h.filter(h => h.ok).length, falhas: ultimas24h.filter(h => !h.ok).length },
    ultimaFalha: ESTADO_EMAIL.ultimaFalha, explicacaoUltimaFalha: explicarFalhaEmail(ESTADO_EMAIL.ultimaFalha),
    ultimoSucesso: ESTADO_EMAIL.ultimoSucesso,
    historico: ESTADO_EMAIL.historico.slice(-20).reverse(),
    // Como o servidor está enxergando VOCÊ agora — serve pra conferir se o IP real está chegando.
    diagnosticoIp: { ipUsadoNosLimites: ipDoCliente(req), reqIpDoExpress: req.ip, xRealIp: req.headers['x-real-ip'] || null, xForwardedFor: req.headers['x-forwarded-for'] || null }
  });
});

// ── EQUIPE DO EVENTO — gestão manual pelo admin ──────────────────────────────
// O produtor só consegue adicionar contas que NÃO são de produtor (regra das rotas dele). Aqui o admin
// resolve os casos que travam por isso: pode adicionar QUALQUER conta (inclusive de outro produtor),
// remover membros, e limpar referências quebradas (ids de contas que não existem mais, que ficavam
// "invisíveis" na equipe e atrapalhavam a conferência).
function resumoMembroEquipe(u) {
  return { id: u.id, nome: u.nome, email: u.email, isOrganizador: !!u.isOrganizador, isAdmin: !!u.isAdmin, ativo: u.ativo !== false };
}
app.get('/api/admin/eventos/:id/equipe', auth, adminOnly, (req, res) => {
  const ev = EVENTOS.find(e => e.id === req.params.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const dono = db.users.find(u => u.id === ev.organizadorId);
  const separar = (ids) => {
    const membros = [], orfaos = [];
    [...new Set(ids || [])].forEach(id => {
      const u = db.users.find(x => x.id === id);
      if (u) membros.push(resumoMembroEquipe(u)); else orfaos.push(id);
    });
    return { membros, orfaos };
  };
  const leitura = separar(ev.colaboradoresIds);
  const scanner = separar(ev.colaboradoresScannerIds);
  // Vínculo antigo: a conta aparece como colaboradora de TODOS os eventos desse produtor, não só deste.
  const vinculoAntigo = db.users.filter(u => u.colaboradorDe && u.colaboradorDe === ev.organizadorId).map(resumoMembroEquipe);
  res.json({
    dono: dono ? resumoMembroEquipe(dono) : null,
    leitura: leitura.membros, orfaosLeitura: leitura.orfaos,
    scanner: scanner.membros, orfaosScanner: scanner.orfaos,
    vinculoAntigo
  });
});
app.post('/api/admin/eventos/:id/equipe', auth, adminOnly, (req, res) => {
  const ev = EVENTOS.find(e => e.id === req.params.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const tipo = req.body.tipo === 'scanner' ? 'scanner' : 'leitura';
  const email = sanitize(req.body.email || '', 150);
  if (!email) return res.status(400).json({ error: 'Informe o e-mail da pessoa.' });
  const pessoa = acharUsuarioPorEmail(email);
  if (!pessoa) return res.status(404).json({ error: 'Não existe conta cadastrada com esse e-mail. A pessoa precisa criar uma conta primeiro.' });
  if (pessoa.id === ev.organizadorId) return res.status(400).json({ error: 'Essa conta já é a dona do evento — não precisa entrar na equipe.' });
  if (pessoa.isAdmin) return res.status(400).json({ error: 'Contas de administrador já enxergam todos os eventos — não precisam entrar na equipe.' });
  const campo = tipo === 'scanner' ? 'colaboradoresScannerIds' : 'colaboradoresIds';
  if (!Array.isArray(ev[campo])) ev[campo] = [];
  if (ev[campo].includes(pessoa.id)) return res.status(400).json({ error: tipo === 'scanner' ? 'Essa pessoa já tem acesso ao scanner deste evento.' : 'Essa pessoa já está na equipe deste evento.' });
  ev[campo].push(pessoa.id);
  persistEventos();
  registrarAuditoria(req.user, 'admin_equipe_adicionou', { eventoId: ev.id, eventoNome: ev.nome, membroId: pessoa.id, membroEmail: pessoa.email, tipo });
  res.status(201).json({ ok: true, membro: resumoMembroEquipe(pessoa) });
});
// tipo = leitura | scanner | vinculo. Para "leitura" e "scanner", o :userId pode ser um id de conta
// que não existe mais (referência quebrada) — é assim que se limpa esse tipo de sujeira.
app.delete('/api/admin/eventos/:id/equipe/:userId', auth, adminOnly, (req, res) => {
  const ev = EVENTOS.find(e => e.id === req.params.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const tipo = ['leitura', 'scanner', 'vinculo'].includes(req.query.tipo) ? req.query.tipo : null;
  if (!tipo) return res.status(400).json({ error: 'Informe o tipo de acesso a remover (leitura, scanner ou vinculo).' });
  const userId = req.params.userId;
  const pessoa = db.users.find(u => u.id === userId);
  if (tipo === 'vinculo') {
    if (!pessoa || pessoa.colaboradorDe !== ev.organizadorId) return res.status(404).json({ error: 'Vínculo não encontrado.' });
    pessoa.colaboradorDe = null;
    saveDB(db);
  } else {
    const campo = tipo === 'scanner' ? 'colaboradoresScannerIds' : 'colaboradoresIds';
    if (!Array.isArray(ev[campo]) || !ev[campo].includes(userId)) return res.status(404).json({ error: 'Essa pessoa não está na equipe deste evento.' });
    ev[campo] = ev[campo].filter(id => id !== userId);
    persistEventos();
  }
  registrarAuditoria(req.user, 'admin_equipe_removeu', { eventoId: ev.id, eventoNome: ev.nome, membroId: userId, membroEmail: pessoa?.email || '(conta inexistente)', tipo });
  res.json({ ok: true });
});

// ── BORDERÔ — documento de fechamento financeiro do evento (acesso e edição só pelo admin) ──
// Traz o resumo de vendas calculado automaticamente (não editável, vem direto dos pedidos pagos),
// mais uma parte editável (despesas do evento e observações) que o admin preenche na hora de
// fechar as contas com o produtor.
app.get('/api/admin/eventos/:id/bordero', auth, adminOnly, (req, res) => {
  const ev = EVENTOS.find(e => e.id === req.params.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const pedidosPagos = PEDIDOS.filter(p => p.eventoId === ev.id && p.status === 'pago');
  const totalIngressos = pedidosPagos.reduce((s, p) => s + (p.tickets || []).length, 0);
  const cortesias = pedidosPagos.reduce((s, p) => s + (p.tickets || []).filter(t => (p.mpPaymentId === 'CORTESIA') || p.geradoPeloProdutor).length, 0);
  const receitaBruta = pedidosPagos.reduce((s, p) => s + p.total, 0);
  const receitaLiquidaProdutor = pedidosPagos.reduce((s, p) => s + (p.valorIngressos !== undefined ? p.valorIngressos : p.total), 0);
  const comissaoPlataforma = pedidosPagos.reduce((s, p) => s + (p.taxaAdministrativa || 0), 0);
  const bordero = ev.bordero || { despesas: [], observacoes: '', fechado: false };
  const totalDespesas = (bordero.despesas || []).reduce((s, d) => s + (d.valor || 0), 0);
  res.json({
    resumoVendas: { totalIngressos, cortesias, pagantes: totalIngressos - cortesias, receitaBruta, receitaLiquidaProdutor, comissaoPlataforma },
    despesas: bordero.despesas || [], observacoes: bordero.observacoes || '', fechado: !!bordero.fechado,
    valorFinalProdutor: Math.round((receitaLiquidaProdutor - totalDespesas) * 100) / 100
  });
});
app.put('/api/admin/eventos/:id/bordero', auth, adminOnly, (req, res) => {
  const ev = EVENTOS.find(e => e.id === req.params.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const { despesas, observacoes, fechado } = req.body;
  const despesasLimpas = Array.isArray(despesas) ? despesas.map(d => ({
    descricao: sanitize(d.descricao || '', 100),
    valor: Math.max(0, parseFloat(d.valor) || 0)
  })).filter(d => d.descricao).slice(0, 50) : [];
  ev.bordero = {
    despesas: despesasLimpas,
    observacoes: sanitize(observacoes || '', 1000),
    fechado: !!fechado,
    editadoPor: req.user.nome, editadoEm: new Date().toISOString()
  };
  persistEventos();
  registrarAuditoria(req.user, 'editou_bordero', { eventoId: ev.id, eventoNome: ev.nome, fechado: ev.bordero.fechado });
  res.json({ ok: true });
});

// ── DOWNLOAD DE E-MAILS (participantes de um evento) — acesso irrestrito de admin ──
app.get('/api/admin/eventos/:id/participantes.csv', auth, adminOnly, (req, res) => {
  const ev = EVENTOS.find(e => e.id === req.params.id);
  if (!ev) return res.status(404).json({ error: 'Evento não encontrado.' });
  const pedidos = PEDIDOS.filter(p => p.eventoId === ev.id && p.status === 'pago');
  const linhas = [['Nome', 'E-mail', 'Telefone', 'Lote', 'Assento', 'Código Ingresso', 'Usado', 'Data da Compra']];
  pedidos.forEach(p => (p.tickets || []).forEach(t => {
    const assento = t.assento ? (t.assentoLabel || assentoParaExibicao(t.assento, ev)) : '—';
    linhas.push([p.comprador?.nome || '', p.comprador?.email || '', p.comprador?.telefone || '', t.loteNome || '', assento, t.codigo, t.usado ? 'Sim' : 'Não', new Date(p.createdAt).toLocaleString('pt-BR')]);
  }));
  const csv = linhas.map(r => r.map(v => '"' + String(v).replace(/"/g, '""') + '"').join(';')).join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="emails-${ev.slug}.csv"`);
  res.send('\uFEFF' + csv);
});

// ── TODOS OS E-MAILS DE TODOS OS EVENTOS EM UM ARQUIVO SÓ ──
app.get('/api/admin/emails-todos.csv', auth, adminOnly, (req, res) => {
  const linhas = [['Nome', 'E-mail', 'Telefone', 'Evento', 'Produtor', 'Lote', 'Data da Compra']];
  PEDIDOS.filter(p => p.status === 'pago').forEach(p => {
    const ev = EVENTOS.find(e => e.id === p.eventoId);
    const organizador = db.users.find(u => u.id === ev?.organizadorId);
    (p.tickets || []).forEach(t => {
      linhas.push([p.comprador?.nome || '', p.comprador?.email || '', p.comprador?.telefone || '', ev?.nome || '—', organizador?.nomePublico || organizador?.nome || '—', t.loteNome || '', new Date(p.createdAt).toLocaleString('pt-BR')]);
    });
  });
  const csv = linhas.map(r => r.map(v => '"' + String(v).replace(/"/g, '""') + '"').join(';')).join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="emails-todos-eventos.csv"`);
  res.send('\uFEFF' + csv);
});

// ── RELATÓRIO FINANCEIRO — comissões recebidas pela plataforma ──
app.get('/api/admin/financeiro', auth, adminOnly, (req, res) => {
  const pedidosPagos = PEDIDOS.filter(p => p.status === 'pago');
  // VOLUME TRANSACIONADO = soma do valor dos INGRESSOS vendidos. A comissão (taxa) é calculada em cima dele e não entra no volume.
  // `totalCobrado` = o que de fato passou pelo gateway (ingressos + taxa − crédito) — só informativo.
  const vol = p => valorProdutorPedido(p);
  const totalReceita = pedidosPagos.reduce((s, p) => s + vol(p), 0);
  const totalCobrado = pedidosPagos.reduce((s, p) => s + p.total, 0);
  const totalComissao = pedidosPagos.reduce((s, p) => s + ((p.taxaAdministrativa !== undefined ? p.taxaAdministrativa : (p.marketplaceFee || 0))), 0);

  // Por evento
  const porEventoMap = {};
  pedidosPagos.forEach(p => {
    if (!porEventoMap[p.eventoId]) porEventoMap[p.eventoId] = { receita: 0, comissao: 0, pedidos: 0 };
    porEventoMap[p.eventoId].receita += vol(p);
    porEventoMap[p.eventoId].comissao += ((p.taxaAdministrativa !== undefined ? p.taxaAdministrativa : (p.marketplaceFee || 0)));
    porEventoMap[p.eventoId].pedidos += 1;
  });
  const porEvento = Object.entries(porEventoMap).map(([eventoId, d]) => {
    const ev = EVENTOS.find(e => e.id === eventoId);
    const organizador = db.users.find(u => u.id === ev?.organizadorId);
    return { eventoId, eventoNome: ev?.nome || '—', organizadorNome: organizador?.nomePublico || organizador?.nome || '—', ...d };
  }).sort((a, b) => b.comissao - a.comissao);

  // Por mês (últimos 12 meses, incluindo meses sem venda nenhuma — pro gráfico não ter buracos)
  const porMesMap = {};
  pedidosPagos.forEach(p => {
    const mes = (p.pagoEm || p.createdAt).slice(0, 7); // YYYY-MM
    if (!porMesMap[mes]) porMesMap[mes] = { receita: 0, comissao: 0, pedidos: 0 };
    porMesMap[mes].receita += vol(p);
    porMesMap[mes].comissao += ((p.taxaAdministrativa !== undefined ? p.taxaAdministrativa : (p.marketplaceFee || 0)));
    porMesMap[mes].pedidos += 1;
  });
  const porMesTodos = Object.entries(porMesMap).map(([mes, d]) => ({ mes, ...d })).sort((a, b) => a.mes.localeCompare(b.mes));
  const ultimos12Meses = [];
  const dataRef = new Date();
  for (let i = 11; i >= 0; i--) {
    const d = new Date(dataRef.getFullYear(), dataRef.getMonth() - i, 1);
    const chave = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const encontrado = porMesMap[chave];
    ultimos12Meses.push({ mes: chave, receita: encontrado?.receita || 0, comissao: encontrado?.comissao || 0, pedidos: encontrado?.pedidos || 0 });
  }

  // Por dia (últimos 30 dias, incluindo dias sem venda)
  const porDiaMap = {};
  pedidosPagos.forEach(p => {
    const dia = (p.pagoEm || p.createdAt).slice(0, 10); // YYYY-MM-DD
    if (!porDiaMap[dia]) porDiaMap[dia] = { receita: 0, comissao: 0, pedidos: 0 };
    porDiaMap[dia].receita += vol(p);
    porDiaMap[dia].comissao += ((p.taxaAdministrativa !== undefined ? p.taxaAdministrativa : (p.marketplaceFee || 0)));
    porDiaMap[dia].pedidos += 1;
  });
  const ultimos30Dias = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(dataRef.getTime() - i * 24 * 60 * 60 * 1000);
    const chave = d.toISOString().slice(0, 10);
    const encontrado = porDiaMap[chave];
    ultimos30Dias.push({ dia: chave, receita: encontrado?.receita || 0, comissao: encontrado?.comissao || 0, pedidos: encontrado?.pedidos || 0 });
  }

  res.json({ totalReceita, totalCobrado, totalComissao, totalPedidos: pedidosPagos.length, porEvento, porMes: porMesTodos, ultimos12Meses, ultimos30Dias });
});

// ── DRE DA PLATAFORMA — demonstração do resultado do exercício (admin) ──
// Receita da Lota = taxa administrativa cobrada À PARTE do comprador (o produtor recebe 100% do ingresso).
// VOLUME TRANSACIONADO = valor dos ingressos vendidos (a taxa é calculada em cima dele, não é somada a ele). O volume é repasse dos produtores e NÃO é receita.
// Taxas de gateway e impostos são ESTIMADOS pelas premissas editáveis (db.dreConfig), pois o sistema não recebe
// o extrato real do Asaas/Mercado Pago. Despesas operacionais vêm dos lançamentos manuais (DESPESAS_PLAT).
const CATEGORIAS_DESPESA = ['Infraestrutura e servidor', 'Software e ferramentas', 'Marketing e anúncios', 'Pessoal e pró-labore', 'Contabilidade e jurídico', 'Tarifas bancárias', 'Impostos fixos / taxas', 'Outras despesas'];
const MESES_ABREV = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const mesBR = iso => new Date(new Date(iso).getTime() - 3 * 3600 * 1000).toISOString().slice(0, 7); // fuso de Brasília
const taxaDoPedido = p => p.taxaAdministrativa !== undefined ? (p.taxaAdministrativa || 0) : (p.marketplaceFee || 0);
const valorProdutorPedido = p => p.valorIngressos !== undefined ? (p.valorIngressos || 0) : ((p.total || 0) - taxaDoPedido(p));
// ── TAXA DE PAGAMENTO repassada ao comprador ──
// O Asaas desconta a tarifa do valor cobrado (C × p% + fixo). Para a Lota receber o valor-base B inteiro:
//   C = (B + fixo) / (1 − p)   →   taxa = C − B   (a conta já cobre a "tarifa sobre a própria taxa").
// As alíquotas vêm das Premissas (tabela do Asaas). O servidor é quem decide o valor — a tela só exibe a prévia.
function categoriaTaxaPagamento(metodo, parcelas) {
  if (metodo === 'pix') return 'pix';
  if (metodo === 'boleto') return 'boleto';
  return parcelas > 1 ? 'cartaoParcelado' : 'cartaoAvista';
}
function aliquotaTaxaPagamento(categoria, cfg) {
  if (categoria === 'pix') return { p: cfg.gatewayPixPercent || 0, f: cfg.gatewayPixFixo || 0 };
  if (categoria === 'boleto') return { p: cfg.gatewayBoletoPercent || 0, f: cfg.gatewayBoletoFixo || 0 };
  if (categoria === 'cartaoAvista') return { p: cfg.gatewayCartaoAvistaPercent || 0, f: cfg.gatewayCartaoFixo || 0 };
  return { p: cfg.gatewayCartaoPercent || 0, f: cfg.gatewayCartaoFixo || 0 };
}
// Qual provedor processa ESTE pedido. Padrão = provedor global; com o roteamento ligado (e o Asaas como principal), PIX abaixo do limite vai pro Mercado Pago.
function provedorDoPedido(metodo, total) {
  const rt = db.roteamentoPix || {};
  if (db.provedorPagamento === 'asaas' && rt.ativo && metodo === 'pix' && MP_PLATFORM_TOKEN && total > 0 && total < (Number(rt.limiteTotal) || 0)) return 'mercadopago';
  return db.provedorPagamento;
}
function calcularTaxaPagamento(base, metodo, parcelas, provedor) {
  const tc = db.taxaPagamentoConfig || {};
  if (!tc.ativo || db.provedorPagamento !== 'asaas' || !(base > 0)) return { taxa: 0, categoria: null };
  const categoria = categoriaTaxaPagamento(metodo, parcelas);
  if (!tc[categoria]) return { taxa: 0, categoria };
  const cfgT = db.dreConfig || {};
  const viaMp = provedor === 'mercadopago' && categoria === 'pix';
  const { p, f } = viaMp ? { p: cfgT.gatewayPixMpPercent || 0, f: cfgT.gatewayPixMpFixo || 0 } : aliquotaTaxaPagamento(categoria, cfgT);
  if (p >= 99) return { taxa: 0, categoria };
  const cobrado = (base + f) / (1 - p / 100);
  return { taxa: Math.round((cobrado - base) * 100) / 100, categoria, percent: p, fixo: f };
}
// Parâmetros que a tela pública precisa para mostrar a prévia (a cobrança real é sempre recalculada no servidor)
function taxaPagamentoPublica() {
  const tc = db.taxaPagamentoConfig || {};
  if (!tc.ativo || db.provedorPagamento !== 'asaas') return { ativo: false };
  const cfg = db.dreConfig || {}, out = { ativo: true };
  ['pix', 'boleto', 'cartaoAvista', 'cartaoParcelado'].forEach(c => { out[c] = tc[c] ? aliquotaTaxaPagamento(c, cfg) : null; });
  const rt = db.roteamentoPix || {};
  if (rt.ativo && MP_PLATFORM_TOKEN && tc.pix) { out.pixMp = { p: cfg.gatewayPixMpPercent || 0, f: cfg.gatewayPixMpFixo || 0 }; out.pixLimite = Number(rt.limiteTotal) || 0; }
  return out;
}
// Taxa REAL do Asaas (valor cobrado − valor líquido, vindos do webhook/sincronização). Se só parte das parcelas
// foi recebida, proporcionaliza pela taxa efetiva já observada. Sem dado real, devolve null → usa estimativa.
function taxaGatewayReal(p) {
  const pays = [...Object.values(p.asaasPagamentos || {}), ...Object.values(p.mpPagamentos || {})];
  if (!pays.length || !(p.total > 0)) return null;
  const somaValor = pays.reduce((s, x) => s + (x.valor || 0), 0), taxa = pays.reduce((s, x) => s + ((x.valor || 0) - (x.liquido || 0)), 0);
  if (!(somaValor > 0) || taxa < 0 || taxa > somaValor * 0.2) return null; // tarifa > 20% do valor = dado implausível (ex.: cobrança estornada) → usa estimativa
  return somaValor < p.total - 0.05 ? taxa * (p.total / somaValor) : taxa;
}
// Provedor que de fato processou o pedido (pedidos antigos sem o campo contam como Asaas, como o DRE já fazia)
const provedorDoPedidoGravado = p => (p.provedorPagamento && p.provedorPagamento !== 'asaas') ? 'mercadopago' : 'asaas';
function custoGatewayPedido(p, cfg) {
  if (!(p.total > 0) || p.mpPaymentId === 'CORTESIA') return 0;
  const real = taxaGatewayReal(p);
  if (real !== null) return real;
  const viaMp = provedorDoPedidoGravado(p) === 'mercadopago';
  const m = p.metodoEscolhido === 'pix' ? (viaMp ? ['gatewayPixMpPercent', 'gatewayPixMpFixo'] : ['gatewayPixPercent', 'gatewayPixFixo']) : p.metodoEscolhido === 'cartao' ? (viaMp ? ['gatewayCartaoMpPercent', ''] : [p.parcelasEscolhidas === 1 ? 'gatewayCartaoAvistaPercent' : 'gatewayCartaoPercent', 'gatewayCartaoFixo']) : p.metodoEscolhido === 'boleto' ? ['gatewayBoletoPercent', 'gatewayBoletoFixo'] : ['gatewayOutroPercent', 'gatewayOutroFixo'];
  return p.total * (cfg[m[0]] || 0) / 100 + (cfg[m[1]] || 0);
}
// Guarda no pedido o valor cobrado e o líquido de cada cobrança do Asaas (a diferença é a tarifa real).
function registrarTaxaAsaas(pedido, pay) {
  if (!pay || !pay.id || typeof pay.value !== 'number' || typeof pay.netValue !== 'number') return false;
  pedido.asaasPagamentos = pedido.asaasPagamentos || {};
  pedido.asaasPagamentos[pay.id] = { valor: pay.value, liquido: pay.netValue, tipo: pay.billingType || null, parcelas: pay.installmentCount || 1 };
  const mapa = { PIX: 'pix', CREDIT_CARD: 'cartao', BOLETO: 'boleto' };
  if (mapa[pay.billingType]) pedido.metodoEscolhido = mapa[pay.billingType]; // o real vence o que o comprador clicou
  return true;
}

// Guarda no pedido o valor cobrado e o líquido recebido do Mercado Pago (a diferença é a tarifa real).
function registrarTaxaMP(pedido, pay) {
  if (!pay || !pay.id || !['approved', 'refunded', 'charged_back'].includes(pay.status)) return false;
  const valor = Number(pay.transaction_amount), liquido = Number(pay.transaction_details && pay.transaction_details.net_received_amount);
  if (!(valor > 0) || !(liquido > 0) || liquido > valor) return false;
  pedido.mpPagamentos = pedido.mpPagamentos || {};
  pedido.mpPagamentos[pay.id] = { valor, liquido, tipo: pay.payment_type_id || null, parcelas: pay.installments || 1 };
  if (pay.payment_type_id === 'bank_transfer' || pay.payment_method_id === 'pix') pedido.metodoEscolhido = 'pix';
  else if (pay.payment_type_id === 'credit_card' || pay.payment_type_id === 'debit_card') pedido.metodoEscolhido = 'cartao';
  return true;
}

function despesasDoMes(chaveMes, hojeMes) {
  const lista = [];
  DESPESAS_PLAT.forEach(d => {
    const mesIni = (d.data || '').slice(0, 7);
    if (!mesIni) return;
    if (!d.recorrente) { if (mesIni === chaveMes) lista.push(d); return; }
    if (chaveMes >= mesIni && (!d.fimRecorrencia || chaveMes <= d.fimRecorrencia) && chaveMes <= hojeMes) lista.push(d);
  });
  return lista;
}
function calcularDRE(ano) {
  const cfg = { impostoReceitaPercent: 0, impostoLucroPercent: 0, ...db.dreConfig };
  const hojeMes = mesBR(new Date().toISOString());
  const vazioMes = () => ({ pedidos: 0, ingressos: 0, volumeCobrado: 0, repasseProdutores: 0, taxaBruta: 0, creditos: 0, reembolsos: 0, qtdReembolsos: 0, gateway: 0, volumeReembolsado: 0, repasseReembolsado: 0, gatewayReal: 0, tarifasRep: 0, tarifasRepReemb: 0, gwAsaas: 0, gwMp: 0 });
  const meses = Array.from({ length: 12 }, () => vazioMes());
  const porEvento = {}, porProdutor = {}, porMetodo = {}, porProvedor = {};
  const pagosOuReemb = PEDIDOS.filter(p => (p.status === 'pago' || p.status === 'reembolsado') && p.total > 0 && p.mpPaymentId !== 'CORTESIA');
  pagosOuReemb.forEach(p => {
    const dataPag = p.pagoEm || p.createdAt;
    if (mesBR(dataPag).slice(0, 4) === String(ano)) {
      const m = meses[parseInt(mesBR(dataPag).slice(5, 7)) - 1];
      const taxa = taxaDoPedido(p), cred = p.creditoAplicado || 0, gw = custoGatewayPedido(p, cfg);
      m.pedidos++; m.ingressos += (p.tickets || []).length || (p.itens || []).reduce((s, it) => s + it.qtd, 0);
      m.volumeCobrado += p.total; m.repasseProdutores += valorProdutorPedido(p); m.taxaBruta += taxa; m.creditos += cred; m.gateway += gw; if (provedorDoPedidoGravado(p) === 'mercadopago') m.gwMp += gw; else m.gwAsaas += gw; m.tarifasRep += p.taxaPagamento || 0; if (taxaGatewayReal(p) !== null) { m.gatewayReal += gw; m.pedidosReais = (m.pedidosReais || 0) + 1; }
      const ev = EVENTOS.find(e => e.id === p.eventoId);
      const e = porEvento[p.eventoId] = porEvento[p.eventoId] || { eventoId: p.eventoId, eventoNome: ev?.nome || '—', organizadorId: ev?.organizadorId, pedidos: 0, volume: 0, taxaBruta: 0, creditos: 0, reembolsos: 0, gateway: 0 };
      e.pedidos++; e.volume += valorProdutorPedido(p); e.taxaBruta += taxa; e.creditos += cred; e.gateway += gw; e.tarifas = (e.tarifas || 0) + (p.taxaPagamento || 0);
      const met = p.metodoEscolhido || 'nao_informado', prov = provedorDoPedidoGravado(p);
      const mt = porMetodo[prov + '|' + met] = porMetodo[prov + '|' + met] || { metodo: met, provedor: prov, pedidos: 0, volume: 0, gateway: 0 };
      mt.pedidos++; mt.volume += p.total; mt.gateway += gw;
      const pv = porProvedor[prov] = porProvedor[prov] || { provedor: prov, pedidos: 0, volume: 0, gateway: 0, reais: 0, comissao: 0 };
      pv.pedidos++; pv.volume += p.total; pv.gateway += gw; pv.comissao += taxa; if (taxaGatewayReal(p) !== null) pv.reais++;
    }
    const dataReemb = p.reembolsadoEm || dataPag; // pedidos antigos sem data de estorno: usa a data do pagamento
    if (p.status === 'reembolsado' && mesBR(dataReemb).slice(0, 4) === String(ano)) {
      const m = meses[parseInt(mesBR(dataReemb).slice(5, 7)) - 1];
      m.repasseReembolsado += valorProdutorPedido(p); m.tarifasRepReemb += p.taxaPagamento || 0;
      const perdida = Math.max(0, taxaDoPedido(p) - (p.creditoAplicado || 0));
      m.reembolsos += perdida; m.qtdReembolsos++;
      const e = porEvento[p.eventoId]; if (e) e.reembolsos += perdida;
    }
  });
  // Monta linhas mensais do DRE
  const dreMeses = meses.map((m, i) => {
    const chave = `${ano}-${String(i + 1).padStart(2, '0')}`;
    const futuro = chave > hojeMes;
    const receitaLiquida = m.taxaBruta - m.creditos - m.reembolsos;
    const impostoReceita = receitaLiquida * (cfg.impostoReceitaPercent || 0) / 100; // reembolso reduz a base
    const tarifasRepassadas = m.tarifasRep - m.tarifasRepReemb; // taxa de pagamento cobrada dos compradores (líquida de reembolsos)
    const margemContribuicao = receitaLiquida - m.gateway + tarifasRepassadas - impostoReceita;
    const lancs = futuro ? [] : despesasDoMes(chave, hojeMes);
    const despesasPorCategoria = {};
    lancs.forEach(d => { despesasPorCategoria[d.categoria] = (despesasPorCategoria[d.categoria] || 0) + d.valor; });
    const despesas = lancs.reduce((s, d) => s + d.valor, 0);
    const resultadoOperacional = margemContribuicao - despesas;
    return {
      mes: chave, futuro, pedidos: m.pedidos, ingressos: m.ingressos, volumeCobrado: r2(m.volumeCobrado), volumeBruto: r2(m.repasseProdutores), volumeReembolsado: r2(m.repasseReembolsado), volumeLiquido: r2(m.repasseProdutores - m.repasseReembolsado), repasseBruto: r2(m.repasseProdutores), repasseProdutores: r2(m.repasseProdutores - m.repasseReembolsado), gatewayReal: r2(m.gatewayReal), pedidosReais: m.pedidosReais || 0, gatewayAsaas: r2(m.gwAsaas), gatewayMp: r2(m.gwMp),
      receitaBruta: r2(m.taxaBruta), creditos: r2(m.creditos), reembolsos: r2(m.reembolsos), qtdReembolsos: m.qtdReembolsos, receitaLiquida: r2(receitaLiquida),
      gateway: r2(m.gateway), tarifasRepassadas: r2(tarifasRepassadas), impostoReceita: r2(impostoReceita), margemContribuicao: r2(margemContribuicao),
      despesas: r2(despesas), despesasPorCategoria: Object.fromEntries(Object.entries(despesasPorCategoria).map(([k, v]) => [k, r2(v)])),
      resultadoOperacional: r2(resultadoOperacional), impostoLucro: 0, lucroLiquido: r2(resultadoOperacional)
    };
  });
  // Imposto sobre o lucro só incide se o ANO fechar positivo (rateado pelo resultado de cada mês)
  if (dreMeses.reduce((s, m) => s + m.resultadoOperacional, 0) > 0 && cfg.impostoLucroPercent > 0) dreMeses.forEach(m => { m.impostoLucro = r2(m.resultadoOperacional * cfg.impostoLucroPercent / 100); m.lucroLiquido = r2(m.resultadoOperacional - m.impostoLucro); });
  const soma = campo => r2(dreMeses.reduce((s, m) => s + (m[campo] || 0), 0));
  const totais = {};
  ['pedidos', 'ingressos', 'volumeCobrado', 'volumeBruto', 'volumeReembolsado', 'volumeLiquido', 'gatewayReal', 'pedidosReais', 'gatewayAsaas', 'gatewayMp', 'repasseBruto', 'repasseProdutores', 'receitaBruta', 'creditos', 'reembolsos', 'qtdReembolsos', 'receitaLiquida', 'gateway', 'tarifasRepassadas', 'impostoReceita', 'margemContribuicao', 'despesas', 'resultadoOperacional', 'impostoLucro', 'lucroLiquido'].forEach(c => totais[c] = soma(c));
  const despesasPorCategoria = {};
  dreMeses.forEach(m => Object.entries(m.despesasPorCategoria).forEach(([k, v]) => { despesasPorCategoria[k] = r2((despesasPorCategoria[k] || 0) + v); }));
  const mesesDecorridos = String(ano) < hojeMes.slice(0, 4) ? 12 : String(ano) === hojeMes.slice(0, 4) ? parseInt(hojeMes.slice(5, 7)) : 0;
  const mesesComVenda = dreMeses.filter(m => m.receitaLiquida !== 0 || m.pedidos > 0);
  const melhorMes = mesesComVenda.length ? mesesComVenda.reduce((a, b) => b.receitaLiquida > a.receitaLiquida ? b : a) : null;
  const pct = (a, b) => b ? r2(a / b * 100) : null;
  const indicadores = {
    margemContribuicaoPercent: pct(totais.margemContribuicao, totais.receitaLiquida),
    margemLiquidaPercent: pct(totais.lucroLiquido, totais.receitaLiquida),
    takeRatePercent: pct(totais.receitaBruta, totais.repasseBruto), // taxa adm. ÷ valor de ingressos
    gatewayPercentDaReceita: pct(totais.gateway, totais.receitaLiquida),
    gatewayPercentDoVolume: pct(totais.gateway, totais.volumeLiquido),
    receitaSobreVolumePercent: pct(totais.receitaLiquida, totais.volumeLiquido), // quanto do volume fica com a Lota
    pedidosComTaxaReal: totais.pedidosReais, // pedidos cuja tarifa veio do Asaas (o resto é estimativa)
    pedidosSemTaxaReal: totais.pedidos - totais.pedidosReais,
    ticketMedioPedido: totais.pedidos ? r2(totais.volumeBruto / totais.pedidos) : null, // valor médio de ingressos por pedido
    contribuicaoPorPedido: totais.pedidos ? r2(totais.margemContribuicao / totais.pedidos) : null,
    receitaPorPedido: totais.pedidos ? r2(totais.receitaLiquida / totais.pedidos) : null,
    ticketsVendidos: totais.ingressos,
    taxaReembolsoPercent: totais.pedidos ? r2(totais.qtdReembolsos / totais.pedidos * 100) : null,
    mediaMensalReceitaLiquida: mesesDecorridos ? r2(totais.receitaLiquida / mesesDecorridos) : null,
    projecaoAnualReceitaLiquida: mesesDecorridos && mesesDecorridos < 12 ? r2(totais.receitaLiquida / mesesDecorridos * 12) : null,
    pontoEquilibrioMensal: (() => { const mc = totais.receitaLiquida ? totais.margemContribuicao / totais.receitaLiquida : 0; const desp = mesesDecorridos ? totais.despesas / mesesDecorridos : 0; return mc > 0 && desp > 0 ? r2(desp / mc) : null; })(),
    despesaMensalMedia: mesesDecorridos ? r2(totais.despesas / mesesDecorridos) : null,
    pontoEquilibrioPedidos: (() => { const cp = totais.pedidos ? totais.margemContribuicao / totais.pedidos : 0; const desp = mesesDecorridos ? totais.despesas / mesesDecorridos : 0; return cp > 0 && desp > 0 ? Math.ceil(desp / cp) : null; })(),
    melhorMes: melhorMes ? { mes: melhorMes.mes, receitaLiquida: melhorMes.receitaLiquida } : null
  };
  // Comparativo com ano anterior (só totais principais, sem recursão infinita)
  const anoAnt = calcularTotaisSimples(ano - 1, cfg, hojeMes);
  const variacao = (a, b) => b ? r2((a - b) / Math.abs(b) * 100) : null;
  const comparativo = { ano: ano - 1, ...anoAnt, variacao: { receitaLiquida: variacao(totais.receitaLiquida, anoAnt.receitaLiquida), volume: variacao(totais.volumeLiquido, anoAnt.volume), pedidos: variacao(totais.pedidos, anoAnt.pedidos), lucroLiquido: variacao(totais.lucroLiquido, anoAnt.lucroLiquido) } };
  // Repasses (informativo — não é resultado)
  const adiantPagos = r2(ADIANTAMENTOS.filter(a => a.status === 'pago' && (a.pagoEm || a.createdAt || '').slice(0, 4) === String(ano)).reduce((s, a) => s + (a.valor || 0), 0));
  const adiantPendentes = r2(ADIANTAMENTOS.filter(a => a.status === 'pendente').reduce((s, a) => s + (a.valor || 0), 0));
  const eventosLista = Object.values(porEvento).map(e => {
    const receitaLiquida = e.taxaBruta - e.creditos - e.reembolsos;
    const prod = db.users.find(u => u.id === e.organizadorId);
    return { eventoId: e.eventoId, eventoNome: e.eventoNome, organizadorNome: prod?.nomePublico || prod?.nome || '—', pedidos: e.pedidos, volume: r2(e.volume), receitaBruta: r2(e.taxaBruta), creditos: r2(e.creditos), reembolsos: r2(e.reembolsos), receitaLiquida: r2(receitaLiquida), gateway: r2(e.gateway), contribuicao: r2(receitaLiquida - e.gateway + (e.tarifas || 0) - receitaLiquida * (cfg.impostoReceitaPercent || 0) / 100) };
  }).sort((a, b) => b.receitaLiquida - a.receitaLiquida);
  const produtores = {};
  eventosLista.forEach(e => { const k = e.organizadorNome; produtores[k] = produtores[k] || { produtorNome: k, eventos: 0, volume: 0, receitaLiquida: 0 }; produtores[k].eventos++; produtores[k].volume += e.volume; produtores[k].receitaLiquida += e.receitaLiquida; });
  const anosDisponiveis = (() => { const set = new Set([hojeMes.slice(0, 4)]); pagosOuReemb.forEach(p => set.add(mesBR(p.pagoEm || p.createdAt).slice(0, 4))); DESPESAS_PLAT.forEach(d => d.data && set.add(d.data.slice(0, 4))); return [...set].sort().reverse(); })();
  return {
    build: BUILD_ID, ano, anosDisponiveis, geradoEm: new Date().toISOString(), premissas: cfg, feePercent: db.marketplaceFeePercent || 10,
    meses: dreMeses, totais, despesasPorCategoria, indicadores, comparativo,
    repasses: { valorIngressosVendidos: totais.repasseProdutores, adiantamentosPagos: adiantPagos, adiantamentosPendentes: adiantPendentes },
    porEvento: eventosLista, porProdutor: Object.values(produtores).map(p => ({ ...p, volume: r2(p.volume), receitaLiquida: r2(p.receitaLiquida) })).sort((a, b) => b.receitaLiquida - a.receitaLiquida).slice(0, 15),
    porMetodo: Object.values(porMetodo).map(m => ({ ...m, volume: r2(m.volume), gateway: r2(m.gateway) })).sort((a, b) => b.volume - a.volume),
    porProvedor: Object.values(porProvedor).map(v => ({ ...v, volume: r2(v.volume), gateway: r2(v.gateway), comissao: r2(v.comissao), gatewayPercentDaComissao: v.comissao > 0 ? r2(v.gateway / v.comissao * 100) : null })).sort((a, b) => b.volume - a.volume),
    categoriasDespesa: CATEGORIAS_DESPESA
  };
}
function calcularTotaisSimples(ano, cfg, hojeMes) {
  let receitaLiquida = 0, volume = 0, pedidos = 0, gateway = 0, despesas = 0, tarifas = 0;
  PEDIDOS.forEach(p => {
    if (!(p.status === 'pago' || p.status === 'reembolsado') || !(p.total > 0) || p.mpPaymentId === 'CORTESIA') return;
    if (mesBR(p.pagoEm || p.createdAt).slice(0, 4) === String(ano)) { pedidos++; volume += valorProdutorPedido(p); receitaLiquida += taxaDoPedido(p) - (p.creditoAplicado || 0); gateway += custoGatewayPedido(p, cfg); tarifas += p.taxaPagamento || 0; }
    if (p.status === 'reembolsado' && mesBR(p.reembolsadoEm || p.pagoEm || p.createdAt).slice(0, 4) === String(ano)) { receitaLiquida -= Math.max(0, taxaDoPedido(p) - (p.creditoAplicado || 0)); volume -= valorProdutorPedido(p); tarifas -= p.taxaPagamento || 0; }
  });
  for (let i = 1; i <= 12; i++) { const ch = `${ano}-${String(i).padStart(2, '0')}`; if (ch <= hojeMes) despesas += despesasDoMes(ch, hojeMes).reduce((s, d) => s + d.valor, 0); }
  const imposto = receitaLiquida * (cfg.impostoReceitaPercent || 0) / 100;
  const resOp = receitaLiquida - gateway + tarifas - imposto - despesas;
  const lucroLiquido = resOp - (resOp > 0 ? resOp * (cfg.impostoLucroPercent || 0) / 100 : 0);
  return { receitaLiquida: r2(receitaLiquida), volume: r2(volume), pedidos, lucroLiquido: r2(lucroLiquido) };
}
app.get('/api/admin/dre', auth, adminOnly, (req, res) => {
  const anoAtual = parseInt(mesBR(new Date().toISOString()).slice(0, 4));
  const ano = parseInt(req.query.ano) || anoAtual;
  if (ano < 2020 || ano > anoAtual + 1) return res.status(400).json({ error: 'Ano inválido.' });
  res.json(calcularDRE(ano));
});
// Busca no Asaas a tarifa REAL dos pedidos antigos (que ainda não têm o valor líquido guardado). Roda em lotes
// pra não estourar o limite da API; o admin clica de novo até zerar os pendentes.
app.post('/api/admin/dre/sincronizar-taxas-asaas', auth, adminOnly, async (req, res) => {
  const temAsaas = !!ASAAS_API_KEY, temMp = !!MP_PLATFORM_TOKEN;
  if (!temAsaas && !temMp) return res.status(400).json({ error: 'Nenhum gateway configurado (Asaas ou Mercado Pago).' });
  const ehMp = p => provedorDoPedidoGravado(p) === 'mercadopago' && /^\d+$/.test(String(p.mpPaymentId || ''));
  const pendentes = PEDIDOS.filter(p => (p.status === 'pago' || p.status === 'reembolsado') && p.total > 0 && p.mpPaymentId !== 'CORTESIA' && (
    (p.provedorPagamento === 'asaas' && temAsaas && !p.asaasPagamentos && !p.asaasSemTarifa) ||
    (ehMp(p) && temMp && !p.mpPagamentos && !p.mpSemTarifa)));
  const lote = pendentes.slice(0, 40);
  let atualizados = 0, semDados = 0, falhas = 0;
  for (const p of lote) {
    try {
      if (p.provedorPagamento === 'asaas') {
        let lista = [];
        if (p.checkoutSessionAsaas) { const r = await asaasFetch(`/payments?checkoutSession=${encodeURIComponent(p.checkoutSessionAsaas)}`); if (r.ok) lista = r.data.data || []; else { falhas++; continue; } }
        if (!lista.length && p.mpPaymentId) { const r = await asaasFetch(`/payments/${encodeURIComponent(p.mpPaymentId)}`); if (r.ok && r.data && r.data.id) lista = [r.data]; else if (!p.checkoutSessionAsaas) { const r2 = await asaasFetch(`/payments?checkoutSession=${encodeURIComponent(p.mpPaymentId)}`); if (r2.ok) lista = r2.data.data || []; } }
        const pagas = lista.filter(x => ['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH', 'REFUNDED'].includes(x.status));
        let ok = false; pagas.forEach(x => { if (registrarTaxaAsaas(p, x)) ok = true; });
        if (ok) atualizados++; else { p.asaasSemTarifa = true; semDados++; }
      } else {
        const r = await fetch(`${MP_API}/v1/payments/${encodeURIComponent(p.mpPaymentId)}`, { headers: { 'Authorization': `Bearer ${MP_PLATFORM_TOKEN}` } });
        if (!r.ok) { if (r.status === 404) { p.mpSemTarifa = true; semDados++; } else falhas++; continue; }
        const pay = await r.json();
        if (registrarTaxaMP(p, pay)) atualizados++; else { p.mpSemTarifa = true; semDados++; }
      }
    } catch (e) { falhas++; }
    await new Promise(r => setTimeout(r, 150));
  }
  persistPedidos();
  registrarAuditoria(req.user, 'sincronizou_taxas_gateways', { atualizados, semDados, falhas });
  res.json({ ok: true, atualizados, semDados, falhas, restantes: Math.max(0, pendentes.length - lote.length) });
});
// ── Roteamento do PIX entre Asaas e Mercado Pago ──
app.get('/api/admin/roteamento-pix', auth, adminOnly, (req, res) => {
  const cfg = db.dreConfig || {}, rt = db.roteamentoPix || {}, fee = db.marketplaceFeePercent || 10;
  const fixoA = cfg.gatewayPixFixo || 0, pA = (cfg.gatewayPixPercent || 0) / 100, fixoM = cfg.gatewayPixMpFixo || 0, pM = (cfg.gatewayPixMpPercent || 0) / 100;
  // ponto em que as duas tarifas se igualam: fixoA + pA·T = fixoM + pM·T  →  abaixo dele o Mercado Pago é mais barato
  const limiteSugerido = pM > pA && fixoA > fixoM ? Math.floor((fixoA - fixoM) / (pM - pA)) : null;
  const exemplos = [30, 50, 100, 200, 300].map(ing => {
    const total = r2(ing * (1 + fee / 100)), comissao = r2(ing * fee / 100);
    const asaas = r2(fixoA + pA * total), mp = r2(fixoM + pM * total);
    return { ingresso: ing, total, comissao, asaas, mp, asaasPercentDaComissao: comissao ? r2(asaas / comissao * 100) : null, mpPercentDaComissao: comissao ? r2(mp / comissao * 100) : null, usaMp: !!(rt.ativo && total < (rt.limiteTotal || 0)) };
  });
  res.json({ config: rt, provedorAtivo: db.provedorPagamento, mercadopagoConfigurado: !!MP_PLATFORM_TOKEN, webhookSecretConfigurado: !!MP_WEBHOOK_SECRET, asaasConfigurado: !!ASAAS_API_KEY, limiteSugerido, exemplos, premissas: { pixAsaasPercent: cfg.gatewayPixPercent || 0, pixAsaasFixo: fixoA, pixMpPercent: cfg.gatewayPixMpPercent || 0, pixMpFixo: fixoM } });
});
app.put('/api/admin/roteamento-pix', auth, adminOnly, (req, res) => {
  const antes = { ...db.roteamentoPix }, novo = { ...antes };
  if (req.body.limiteTotal !== undefined) {
    const v = parseFloat(String(req.body.limiteTotal).replace(',', '.'));
    if (!isFinite(v) || v < 1 || v > 5000) return res.status(400).json({ error: 'Limite inválido (use um valor entre R$ 1 e R$ 5.000).' });
    novo.limiteTotal = Math.round(v * 100) / 100;
  }
  if (req.body.ativo !== undefined) {
    novo.ativo = !!req.body.ativo;
    if (novo.ativo && !MP_PLATFORM_TOKEN) return res.status(400).json({ error: 'MP_ACCESS_TOKEN não está configurado no servidor.' });
    if (novo.ativo && db.provedorPagamento !== 'asaas') return res.status(400).json({ error: 'O roteamento só vale com o Asaas como provedor principal (Configurações › Provedor de pagamento).' });
  }
  db.roteamentoPix = novo; saveDB(db);
  registrarAuditoria(req.user, 'alterou_roteamento_pix', { antes, depois: novo });
  res.json({ ok: true, config: novo });
});
app.get('/api/admin/taxa-pagamento', auth, adminOnly, (req, res) => {
  const cfg = db.dreConfig || {};
  // prévia independente do liga/desliga: quanto seria a taxa sobre um ingresso de R$ 100 (+ comissão de R$ 10 = base R$ 110)
  const previa = {};
  ['pix', 'boleto', 'cartaoAvista', 'cartaoParcelado'].forEach(c => { const { p, f } = aliquotaTaxaPagamento(c, cfg); previa[c] = { percent: p, fixo: f, taxaSobre110: Math.round(((110 + f) / (1 - p / 100) - 110) * 100) / 100 }; });
  res.json({ config: db.taxaPagamentoConfig, provedor: db.provedorPagamento, previa });
});
app.put('/api/admin/taxa-pagamento', auth, adminOnly, (req, res) => {
  const antes = db.taxaPagamentoConfig, novo = { ...antes };
  for (const k of ['ativo', 'pix', 'boleto', 'cartaoAvista', 'cartaoParcelado']) if (req.body[k] !== undefined) novo[k] = !!req.body[k];
  db.taxaPagamentoConfig = novo; saveDB(db);
  registrarAuditoria(req.user, 'alterou_taxa_pagamento', { antes, depois: novo });
  res.json({ ok: true, config: novo });
});
app.get('/api/admin/dre/config', auth, adminOnly, (req, res) => res.json({ premissas: db.dreConfig, categorias: CATEGORIAS_DESPESA }));
app.put('/api/admin/dre/config', auth, adminOnly, (req, res) => {
  const campos = ['impostoReceitaPercent', 'impostoLucroPercent', 'gatewayCartaoAvistaPercent', 'gatewayPixPercent', 'gatewayPixFixo', 'gatewayCartaoPercent', 'gatewayCartaoFixo', 'gatewayBoletoPercent', 'gatewayBoletoFixo', 'gatewayOutroPercent', 'gatewayOutroFixo', 'gatewayPixMpPercent', 'gatewayPixMpFixo', 'gatewayCartaoMpPercent'];
  const novo = { ...db.dreConfig };
  for (const c of campos) {
    if (req.body[c] === undefined) continue;
    const v = parseFloat(String(req.body[c]).replace(',', '.'));
    const limite = c.endsWith('Percent') ? 100 : 1000;
    if (!isFinite(v) || v < 0 || v > limite) return res.status(400).json({ error: `Valor inválido em ${c}.` });
    novo[c] = v;
  }
  const antes = db.dreConfig; db.dreConfig = novo; saveDB(db);
  registrarAuditoria(req.user, 'alterou_premissas_dre', { antes, depois: novo });
  res.json({ ok: true, premissas: novo });
});
function limparDespesa(b) {
  const valor = Math.round((parseFloat(String(b.valor).replace(',', '.')) || 0) * 100) / 100;
  const data = /^\d{4}-\d{2}-\d{2}$/.test(b.data || '') ? b.data : null;
  const categoria = CATEGORIAS_DESPESA.includes(b.categoria) ? b.categoria : 'Outras despesas';
  const fim = /^\d{4}-\d{2}$/.test(b.fimRecorrencia || '') ? b.fimRecorrencia : null;
  return { erro: !(valor > 0) ? 'Informe um valor maior que zero.' : !data ? 'Informe a data.' : !sanitize(b.descricao || '', 120) ? 'Informe a descrição.' : null,
    d: { data, categoria, descricao: sanitize(b.descricao || '', 120), valor, recorrente: !!b.recorrente, fimRecorrencia: b.recorrente ? fim : null } };
}
app.get('/api/admin/dre/despesas', auth, adminOnly, (req, res) => res.json({ despesas: [...DESPESAS_PLAT].sort((a, b) => (b.data || '').localeCompare(a.data || '')), categorias: CATEGORIAS_DESPESA }));
app.post('/api/admin/dre/despesas', auth, adminOnly, (req, res) => {
  const { erro, d } = limparDespesa(req.body);
  if (erro) return res.status(400).json({ error: erro });
  const nova = { id: uuidv4(), ...d, criadoPor: req.user.nome, createdAt: new Date().toISOString() };
  DESPESAS_PLAT.push(nova); persistDespesasPlat();
  registrarAuditoria(req.user, 'lancou_despesa_plataforma', { descricao: nova.descricao, valor: nova.valor, categoria: nova.categoria });
  res.status(201).json({ despesa: nova });
});
app.put('/api/admin/dre/despesas/:id', auth, adminOnly, (req, res) => {
  const atual = DESPESAS_PLAT.find(x => x.id === req.params.id);
  if (!atual) return res.status(404).json({ error: 'Lançamento não encontrado.' });
  const { erro, d } = limparDespesa(req.body);
  if (erro) return res.status(400).json({ error: erro });
  Object.assign(atual, d, { editadoPor: req.user.nome, editadoEm: new Date().toISOString() }); persistDespesasPlat();
  registrarAuditoria(req.user, 'editou_despesa_plataforma', { id: atual.id, descricao: atual.descricao, valor: atual.valor });
  res.json({ despesa: atual });
});
app.delete('/api/admin/dre/despesas/:id', auth, adminOnly, (req, res) => {
  const i = DESPESAS_PLAT.findIndex(x => x.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: 'Lançamento não encontrado.' });
  const [rem] = DESPESAS_PLAT.splice(i, 1); persistDespesasPlat();
  registrarAuditoria(req.user, 'excluiu_despesa_plataforma', { descricao: rem.descricao, valor: rem.valor });
  res.json({ ok: true });
});
app.get('/api/admin/dre.csv', auth, adminOnly, (req, res) => {
  const ano = parseInt(req.query.ano) || parseInt(mesBR(new Date().toISOString()).slice(0, 4));
  const d = calcularDRE(ano);
  const f = n => (Number(n) || 0).toFixed(2).replace('.', ',');
  const cab = ['Linha', ...d.meses.map(m => MESES_ABREV[parseInt(m.mes.slice(5)) - 1] + '/' + String(ano).slice(2)), 'TOTAL ' + ano];
  const linha = (nome, campo, sinal = 1) => [nome, ...d.meses.map(m => f(m[campo] * sinal)), f(d.totais[campo] * sinal)];
  const linhas = [
    ['DRE — LOTA TICKETERIA — ' + ano], ['Emitido em', new Date().toLocaleString('pt-BR')], ['Premissas', `Imposto s/ receita ${d.premissas.impostoReceitaPercent}% · Imposto s/ lucro ${d.premissas.impostoLucroPercent}% · taxas de gateway estimadas`], [''], cab,
    linha('(+) Receita bruta — taxa administrativa', 'receitaBruta'),
    linha('(−) Créditos de indicação aplicados', 'creditos', -1),
    linha('(−) Reembolsos (taxa devolvida)', 'reembolsos', -1),
    linha('(=) RECEITA LÍQUIDA', 'receitaLiquida'),
    linha('(−) Taxas de gateway (reais + estimadas)', 'gateway', -1),
    linha('      do qual Asaas', 'gatewayAsaas', -1),
    linha('      do qual Mercado Pago', 'gatewayMp', -1),
    linha('(+) Taxa de pagamento repassada aos compradores', 'tarifasRepassadas'),
    linha('(−) Impostos sobre receita (estimados)', 'impostoReceita', -1),
    linha('(=) MARGEM DE CONTRIBUIÇÃO', 'margemContribuicao'),
    linha('(−) Despesas operacionais', 'despesas', -1),
    linha('(=) RESULTADO OPERACIONAL', 'resultadoOperacional'),
    linha('(−) Imposto sobre lucro (estimado)', 'impostoLucro', -1),
    linha('(=) LUCRO LÍQUIDO', 'lucroLiquido'), [''],
    ['Informativo (não é receita da plataforma)'],
    linha('Volume de ingressos vendidos', 'volumeBruto'),
    linha('(−) Ingressos reembolsados', 'volumeReembolsado', -1),
    linha('(=) VOLUME TRANSACIONADO (ingressos)', 'volumeLiquido'),
    linha('Total cobrado dos compradores no gateway (ingressos + taxa − crédito)', 'volumeCobrado'),
        linha('Pedidos pagos', 'pedidos'), linha('Ingressos', 'ingressos'), [''],
    ['Despesas por categoria'], ...Object.entries(d.despesasPorCategoria).map(([k, v]) => [k, f(v)]), [''],
    ['Por evento', 'Produtor', 'Pedidos', 'Volume', 'Receita bruta', 'Créditos', 'Reembolsos', 'Receita líquida', 'Gateway est.', 'Contribuição'],
    ...d.porEvento.map(e => [e.eventoNome, e.organizadorNome, e.pedidos, f(e.volume), f(e.receitaBruta), f(e.creditos), f(e.reembolsos), f(e.receitaLiquida), f(e.gateway), f(e.contribuicao)])
  ];
  const csv = linhas.map(r => r.map(v => '"' + String(v).replace(/"/g, '""') + '"').join(';')).join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="dre-lota-${ano}.csv"`);
  res.send('﻿' + csv);
});

// Financeiro do PRODUTOR — mesmo formato do financeiro do admin, mas só com os próprios eventos, e
// mostrando o valor que ELE recebe (valorIngressos) em vez da comissão da plataforma, já que é isso
// que importa pra ele. Nunca mistura dados de outros produtores.
app.get('/api/produtor/financeiro', auth, organizadorOnly, (req, res) => {
  const meusEventosIds = EVENTOS.filter(e => e.organizadorId === req.user.id).map(e => e.id);
  const pedidosPagos = PEDIDOS.filter(p => p.status === 'pago' && meusEventosIds.includes(p.eventoId));
  const valorLiquido = p => p.valorIngressos !== undefined ? p.valorIngressos : (p.total - ((p.taxaAdministrativa !== undefined ? p.taxaAdministrativa : (p.marketplaceFee || 0))));
  const totalReceita = pedidosPagos.reduce((s, p) => s + valorLiquido(p), 0);

  const porEventoMap = {};
  pedidosPagos.forEach(p => {
    if (!porEventoMap[p.eventoId]) porEventoMap[p.eventoId] = { receita: 0, pedidos: 0 };
    porEventoMap[p.eventoId].receita += valorLiquido(p);
    porEventoMap[p.eventoId].pedidos += 1;
  });
  const porEvento = Object.entries(porEventoMap).map(([eventoId, d]) => {
    const ev = EVENTOS.find(e => e.id === eventoId);
    return { eventoId, eventoNome: ev?.nome || '—', ...d };
  }).sort((a, b) => b.receita - a.receita);

  const porMesMap = {};
  pedidosPagos.forEach(p => {
    const mes = (p.pagoEm || p.createdAt).slice(0, 7);
    if (!porMesMap[mes]) porMesMap[mes] = { receita: 0, pedidos: 0 };
    porMesMap[mes].receita += valorLiquido(p);
    porMesMap[mes].pedidos += 1;
  });
  const dataRef = new Date();
  const ultimos12Meses = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(dataRef.getFullYear(), dataRef.getMonth() - i, 1);
    const chave = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const encontrado = porMesMap[chave];
    ultimos12Meses.push({ mes: chave, receita: encontrado?.receita || 0, pedidos: encontrado?.pedidos || 0 });
  }

  const porDiaMap = {};
  pedidosPagos.forEach(p => {
    const dia = (p.pagoEm || p.createdAt).slice(0, 10);
    if (!porDiaMap[dia]) porDiaMap[dia] = { receita: 0, pedidos: 0 };
    porDiaMap[dia].receita += valorLiquido(p);
    porDiaMap[dia].pedidos += 1;
  });
  const ultimos30Dias = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(dataRef.getTime() - i * 24 * 60 * 60 * 1000);
    const chave = d.toISOString().slice(0, 10);
    const encontrado = porDiaMap[chave];
    ultimos30Dias.push({ dia: chave, receita: encontrado?.receita || 0, pedidos: encontrado?.pedidos || 0 });
  }

  res.json({ totalReceita, totalPedidos: pedidosPagos.length, porEvento, ultimos12Meses, ultimos30Dias });
});

// ── CLUBE DE ASSINANTES — planos mensais com benefícios ──────────────────────
// Um plano é do PRODUTOR (não de um evento específico) — funciona pra todos os eventos dele, igual
// o modelo usado por casas de show/artistas com clube de fãs (cortesia mensal, desconto, acesso
// antecipado). O pagamento recorrente em si (Mercado Pago/Asaas) entra numa etapa seguinte — por
// agora, essas rotas cuidam só de criar/editar/listar os planos.
app.get('/api/produtor/planos', auth, organizadorOnly, (req, res) => {
  const meusPlanos = PLANOS.filter(p => p.produtorId === req.user.id);
  res.json({ planos: meusPlanos });
});
app.post('/api/produtor/planos', auth, organizadorOnly, (req, res) => {
  const { nome, preco, cortesiasPorCiclo, descontoPercentual, acessoAntecipado, antecedenciaHoras, beneficios } = req.body;
  const nomeLimpo = sanitize(nome || '', 60);
  const precoNum = Math.max(1, parseFloat(preco) || 0);
  if (!nomeLimpo) return res.status(400).json({ error: 'Dê um nome ao plano (ex: "Solo", "Dueto").' });
  if (precoNum <= 0) return res.status(400).json({ error: 'Informe o valor mensal do plano.' });
  const beneficiosLimpos = Array.isArray(beneficios) ? beneficios.map(b => sanitize(b || '', 200)).filter(Boolean).slice(0, 20) : [];
  const plano = {
    id: uuidv4(), produtorId: req.user.id, nome: nomeLimpo, preco: precoNum,
    cortesiasPorCiclo: Math.max(0, parseInt(cortesiasPorCiclo) || 0),
    descontoPercentual: Math.max(0, Math.min(100, parseInt(descontoPercentual) || 0)),
    acessoAntecipado: !!acessoAntecipado,
    antecedenciaHoras: Math.max(0, parseInt(antecedenciaHoras) || 24),
    beneficios: beneficiosLimpos, ativo: true, createdAt: new Date().toISOString(),
    idPlanoMercadoPago: null, idPlanoAsaas: null
  };
  PLANOS.push(plano);
  persistPlanos();
  res.status(201).json({ plano });
});
app.patch('/api/produtor/planos/:id', auth, organizadorOnly, (req, res) => {
  const plano = PLANOS.find(p => p.id === req.params.id && p.produtorId === req.user.id);
  if (!plano) return res.status(404).json({ error: 'Plano não encontrado.' });
  const { nome, preco, cortesiasPorCiclo, descontoPercentual, acessoAntecipado, antecedenciaHoras, beneficios, ativo } = req.body;
  if (nome !== undefined) plano.nome = sanitize(nome, 60);
  if (preco !== undefined) plano.preco = Math.max(1, parseFloat(preco) || plano.preco);
  if (cortesiasPorCiclo !== undefined) plano.cortesiasPorCiclo = Math.max(0, parseInt(cortesiasPorCiclo) || 0);
  if (descontoPercentual !== undefined) plano.descontoPercentual = Math.max(0, Math.min(100, parseInt(descontoPercentual) || 0));
  if (acessoAntecipado !== undefined) plano.acessoAntecipado = !!acessoAntecipado;
  if (antecedenciaHoras !== undefined) plano.antecedenciaHoras = Math.max(0, parseInt(antecedenciaHoras) || 24);
  if (Array.isArray(beneficios)) plano.beneficios = beneficios.map(b => sanitize(b || '', 200)).filter(Boolean).slice(0, 20);
  // Desativar um plano NÃO cancela quem já é assinante — só impede gente nova de assinar.
  if (ativo !== undefined) plano.ativo = !!ativo;
  persistPlanos();
  res.json({ plano });
});
app.delete('/api/produtor/planos/:id', auth, organizadorOnly, (req, res) => {
  const plano = PLANOS.find(p => p.id === req.params.id && p.produtorId === req.user.id);
  if (!plano) return res.status(404).json({ error: 'Plano não encontrado.' });
  const temAssinantesAtivos = ASSINATURAS.some(a => a.planoId === plano.id && a.status === 'ativa');
  if (temAssinantesAtivos) return res.status(400).json({ error: 'Esse plano tem assinantes ativos — desative em vez de excluir, ou cancele as assinaturas primeiro.' });
  PLANOS = PLANOS.filter(p => p.id !== plano.id);
  persistPlanos();
  res.json({ ok: true });
});

// Lista pública dos planos ATIVOS de um produtor — usado na tela onde o fã escolhe assinar.
app.get('/api/public/organizadores/:slug/planos', (req, res) => {
  const produtor = db.users.find(u => u.organizadorSlug === req.params.slug && u.isOrganizador);
  if (!produtor) return res.status(404).json({ error: 'Produtor não encontrado.' });
  const planosAtivos = PLANOS.filter(p => p.produtorId === produtor.id && p.ativo);
  res.json({ produtorNome: produtor.nomePublico || produtor.nome, planos: planosAtivos });
});

// Cria a assinatura de verdade — o fã escolhe o provedor (o mesmo configurado pelo admin pra
// pagamentos normais já indica qual usar, mas aceitamos escolher explicitamente também).
app.post('/api/public/planos/:planoId/assinar', auth, async (req, res) => {
  const plano = PLANOS.find(p => p.id === req.params.planoId && p.ativo);
  if (!plano) return res.status(404).json({ error: 'Plano não encontrado ou não está mais disponível.' });
  const jaAssina = ASSINATURAS.find(a => a.planoId === plano.id && a.assinanteUserId === req.user.id && ['ativa', 'pendente'].includes(a.status));
  if (jaAssina) return res.status(400).json({ error: 'Você já tem uma assinatura ativa (ou pendente) pra esse plano.' });

  const proto = req.get('x-forwarded-proto') || 'https';
  const baseUrl = `${proto}://${req.get('host')}`;
  const provedor = db.provedorPagamento || 'mercadopago';

  try {
    if (provedor === 'asaas') {
      if (!ASAAS_API_KEY) return res.status(500).json({ error: 'Assinaturas indisponíveis no momento (Asaas não configurado).' });
      const assinaturaIdPreGerado = uuidv4();
      const checkoutBody = {
        billingTypes: ['CREDIT_CARD'],
        chargeTypes: ['RECURRENT'],
        minutesToExpire: 60,
        callback: {
          successUrl: `${baseUrl}/assinatura-sucesso.html`,
          cancelUrl: `${baseUrl}/assinar.html`,
          expiredUrl: `${baseUrl}/assinar.html`
        },
        items: [{ description: `Assinatura ${plano.nome}`, name: plano.nome, quantity: 1, value: plano.preco }],
        customerData: { name: req.user.nome, email: req.user.email, cpfCnpj: (req.user.cpf || '').replace(/[^\d]/g, '') || undefined },
        subscription: { cycle: 'MONTHLY', nextDueDate: new Date().toISOString().slice(0, 10) },
        externalReference: `assinatura:${assinaturaIdPreGerado}`
      };
      const criacao = await asaasFetch('/checkouts', { method: 'POST', body: JSON.stringify(checkoutBody) });
      if (!criacao.ok) return res.status(400).json({ error: criacao.data.errors?.[0]?.description || 'Erro ao criar assinatura no Asaas.' });

      const assinatura = {
        id: assinaturaIdPreGerado, planoId: plano.id, produtorId: plano.produtorId,
        assinanteUserId: req.user.id, assinanteEmail: req.user.email, assinanteNome: req.user.nome,
        status: 'pendente', provedorPagamento: 'asaas', idExternoAssinatura: null, idCheckoutAsaas: criacao.data.id,
        cicloAtualInicio: null, cicloAtualFim: null, cortesiasUsadasNesteCiclo: 0,
        createdAt: new Date().toISOString(), canceladoEm: null
      };
      ASSINATURAS.push(assinatura);
      persistAssinaturas();
      return res.json({ redirectUrl: criacao.data.link });
    }

    // Mercado Pago — cria (ou reaproveita) o plano de assinatura, depois vincula esse assinante a ele.
    if (!MP_PLATFORM_TOKEN) return res.status(500).json({ error: 'Assinaturas indisponíveis no momento (Mercado Pago não configurado).' });
    let idPlanoMp = plano.idPlanoMercadoPago;
    if (!idPlanoMp) {
      const criaPlano = await fetch(`${MP_API}/preapproval_plan`, {
        method: 'POST', headers: { 'Authorization': `Bearer ${MP_PLATFORM_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reason: `Assinatura ${plano.nome}`,
          auto_recurring: { frequency: 1, frequency_type: 'months', transaction_amount: plano.preco, currency_id: 'BRL' },
          back_url: `${baseUrl}/assinatura-sucesso.html`
        })
      });
      const dadosPlano = await criaPlano.json();
      if (!criaPlano.ok) return res.status(400).json({ error: dadosPlano.message || 'Erro ao criar plano de assinatura no Mercado Pago.' });
      idPlanoMp = dadosPlano.id;
      plano.idPlanoMercadoPago = idPlanoMp;
      persistPlanos();
    }
    const criaAssinatura = await fetch(`${MP_API}/preapproval`, {
      method: 'POST', headers: { 'Authorization': `Bearer ${MP_PLATFORM_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ preapproval_plan_id: idPlanoMp, payer_email: req.user.email, back_url: `${baseUrl}/assinatura-sucesso.html` })
    });
    const dadosAssinatura = await criaAssinatura.json();
    if (!criaAssinatura.ok) return res.status(400).json({ error: dadosAssinatura.message || 'Erro ao criar assinatura no Mercado Pago.' });

    const assinatura = {
      id: uuidv4(), planoId: plano.id, produtorId: plano.produtorId,
      assinanteUserId: req.user.id, assinanteEmail: req.user.email, assinanteNome: req.user.nome,
      status: 'pendente', provedorPagamento: 'mercadopago', idExternoAssinatura: dadosAssinatura.id, idCheckoutAsaas: null,
      cicloAtualInicio: null, cicloAtualFim: null, cortesiasUsadasNesteCiclo: 0,
      createdAt: new Date().toISOString(), canceladoEm: null
    };
    ASSINATURAS.push(assinatura);
    persistAssinaturas();
    res.json({ redirectUrl: dadosAssinatura.init_point });
  } catch (e) {
    console.error('Erro ao criar assinatura:', e.message);
    res.status(500).json({ error: 'Erro ao processar a assinatura. Tente novamente.' });
  }
});

// Lista as assinaturas do fã logado, e as do produtor (assinantes do seu clube).
app.get('/api/auth/minhas-assinaturas', auth, (req, res) => {
  const minhas = ASSINATURAS.filter(a => a.assinanteUserId === req.user.id).map(a => ({ ...a, plano: PLANOS.find(p => p.id === a.planoId) }));
  res.json({ assinaturas: minhas });
});
app.get('/api/produtor/assinantes', auth, organizadorOnly, (req, res) => {
  const meusPlanosIds = new Set(PLANOS.filter(p => p.produtorId === req.user.id).map(p => p.id));
  const assinantes = ASSINATURAS.filter(a => meusPlanosIds.has(a.planoId)).map(a => ({ ...a, plano: PLANOS.find(p => p.id === a.planoId) }));
  res.json({ assinantes });
});

// Corrige o bug do assento "undefined" — limpa entradas corrompidas de assentosOcupados e
// regenera o ID de qualquer zona que tenha ficado com esse valor quebrado. Roda uma vez só,
// em todos os eventos, e diz exatamente o que corrigiu em cada um.
app.post('/api/admin/limpar-assentos-corrompidos', auth, adminOnly, (req, res) => {
  const VALORES_INVALIDOS = ['undefined', 'null', 'nan', ''];
  const relatorio = [];
  for (const ev of EVENTOS) {
    let mudou = false;
    const antesOcupados = (ev.assentosOcupados || []).length;
    if (ev.assentosOcupados) {
      ev.assentosOcupados = ev.assentosOcupados.filter(a => !VALORES_INVALIDOS.includes(String(a).toLowerCase()));
      if (ev.assentosOcupados.length !== antesOcupados) mudou = true;
    }
    let zonasCorrigidas = 0;
    if (ev.mapaVenueZonas) {
      ev.mapaVenueZonas.forEach(z => {
        if (VALORES_INVALIDOS.includes(String(z.id).toLowerCase())) { z.id = uuidv4(); zonasCorrigidas++; mudou = true; }
      });
    }
    if (mudou) {
      relatorio.push({ eventoId: ev.id, eventoNome: ev.nome, assentosRemovidos: antesOcupados - (ev.assentosOcupados || []).length, zonasCorrigidas });
    }
  }
  if (relatorio.length) persistEventos();
  registrarAuditoria(req.user, 'limpou_assentos_corrompidos', { eventosAfetados: relatorio.length });
  res.json({ ok: true, eventosCorrigidos: relatorio });
});

app.get('/api/admin/financeiro.csv', auth, adminOnly, (req, res) => {
  const pedidosPagos = PEDIDOS.filter(p => p.status === 'pago');
  const feePercent = db.marketplaceFeePercent || 10;
  const linhas = [
    ['RELATÓRIO FINANCEIRO — LOTA'],
    ['Data de emissão', new Date().toLocaleString('pt-BR')],
    ['Comissão configurada', feePercent + '%'],
    [''],
    ['Evento', 'Produtor', 'Pedido', 'Comprador', 'Valor dos Ingressos (R$)', 'Comissão Plataforma (R$)', 'Total Cobrado do Comprador (R$)', 'Data']
  ];
  let totalBruto = 0, totalComissao = 0, totalCobradoCsv = 0;
  pedidosPagos.forEach(p => {
    const ev = EVENTOS.find(e => e.id === p.eventoId);
    const organizador = db.users.find(u => u.id === ev?.organizadorId);
    const comissao = (p.taxaAdministrativa !== undefined ? p.taxaAdministrativa : (p.marketplaceFee || 0));
    totalBruto += valorProdutorPedido(p); totalComissao += comissao; totalCobradoCsv += p.total;
    linhas.push([ev?.nome || '—', organizador?.nomePublico || organizador?.nome || '—', p.id.slice(0, 8), p.comprador?.nome || '', valorProdutorPedido(p).toFixed(2).replace('.', ','), comissao.toFixed(2).replace('.', ','), p.total.toFixed(2).replace('.', ','), new Date(p.createdAt).toLocaleDateString('pt-BR')]);
  });
  linhas.push(['']);
  linhas.push(['TOTAL', '', '', '', totalBruto.toFixed(2).replace('.', ','), totalComissao.toFixed(2).replace('.', ','), totalCobradoCsv.toFixed(2).replace('.', ','), '']);
  const csv = linhas.map(r => r.map(v => '"' + String(v).replace(/"/g, '""') + '"').join(';')).join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="financeiro-lota-ticketeria.csv"`);
  res.send('\uFEFF' + csv);
});


// ════════════════════════════════════════════════════════
app.get('/health', (req, res) => {
  res.json({
    status: 'ok', app: 'Lota', build: BUILD_ID, users: db.users.length, eventos: EVENTOS.length,
    provedor_pagamento_ativo: db.provedorPagamento,
    mercadopago: MP_PLATFORM_TOKEN ? '✅' : '❌ (configure MP_ACCESS_TOKEN)',
    mercadopago_chave_publica: MP_PUBLIC_KEY ? '✅' : '❌ (configure MP_PUBLIC_KEY — sem isso, o formulário de cartão não aparece no checkout)',
    suporte_email: SUPORTE_EMAIL ? `✅ (${SUPORTE_EMAIL})` : '❌ (configure SUPORTE_EMAIL — sem isso, mensagens do formulário de contato não geram e-mail de notificação)',
    asaas: ASAAS_API_KEY ? `✅ (${ASAAS_SANDBOX ? 'sandbox' : 'produção'})` : '❌ (configure ASAAS_API_KEY)',
    asaas_webhook_token: ASAAS_WEBHOOK_TOKEN ? '✅ configurado' : '⚠️ não configurado (recomendado configurar ASAAS_WEBHOOK_TOKEN)',
    jwt_secret: JWT_SECRET === 'role_dev_secret_change_in_prod' ? '❌ PADRÃO — qualquer pessoa pode forjar login! Configure JWT_SECRET' : '✅ configurado',
    criptografia_cpf: ENCRYPTION_KEY ? '✅ ativa' : '⚠️ não configurada (recomendado configurar ENCRYPTION_KEY)',
    backup_automatico: fs.existsSync(BACKUP_DIR) ? `✅ ativo (${fs.readdirSync(BACKUP_DIR).length} backup(s) guardado(s))` : '⏳ ainda não rodou (primeiro backup ocorre 1 min após o servidor iniciar)',
    backup_por_email: (SUPORTE_EMAIL || db.users.find(u => u.isAdmin)?.email) ? `✅ enviado pra ${SUPORTE_EMAIL || db.users.find(u => u.isAdmin)?.email}` : '⚠️ sem destinatário configurado (configure SUPORTE_EMAIL)',
    resend_email: !!RESEND_API_KEY ? '✅' : '❌ (configure RESEND_API_KEY)',
    resend_remetente: REMETENTE_DE_TESTE ? '❌ remetente de TESTE (resend.dev) — configure RESEND_FROM_EMAIL com um endereço do seu domínio verificado, senão nenhum cliente recebe e-mail' : `✅ ${RESEND_FROM}`,
    armazenamento_persistente: DATA_DIR === '/data' ? '✅ (Volume configurado — dados seguros em deploys)' : '❌ PERIGO: sem Volume — dados serão perdidos no próximo deploy!',
    data_dir: DATA_DIR,
    uptime: Math.round(process.uptime()) + 's'
  });
});

// ── SEO: sitemap.xml e robots.txt ──
app.get('/robots.txt', (req, res) => {
  const proto = req.get('x-forwarded-proto') || 'https';
  const baseUrl = `${proto}://${req.get('host')}`;
  res.type('text/plain').send(
`User-agent: *
Allow: /
Disallow: /api/
Disallow: /painel.html
Disallow: /admin.html
Disallow: /meus-ingressos.html

Sitemap: ${baseUrl}/sitemap.xml`
  );
});

app.get('/sitemap.xml', (req, res) => {
  const proto = req.get('x-forwarded-proto') || 'https';
  const baseUrl = `${proto}://${req.get('host')}`;
  const paginasFixas = ['', 'sobre-nos.html', 'termos.html', 'privacidade.html'];
  const eventosPublicados = EVENTOS.filter(e => e.status === 'publicado');
  const cidadesUnicas = [...new Set(eventosPublicados.map(e => e.cidade).filter(Boolean))];
  const categoriasUnicas = [...new Set(eventosPublicados.map(e => e.categoria).filter(Boolean))];

  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';
  paginasFixas.forEach(p => { xml += `  <url><loc>${baseUrl}/${p}</loc><changefreq>daily</changefreq><priority>${p === '' ? '1.0' : '0.5'}</priority></url>\n`; });
  eventosPublicados.forEach(ev => {
    xml += `  <url><loc>${baseUrl}/e/${ev.slug}</loc><lastmod>${(ev.updatedAt || ev.createdAt).slice(0, 10)}</lastmod><changefreq>daily</changefreq><priority>0.9</priority></url>\n`;
  });
  cidadesUnicas.forEach(cidade => {
    xml += `  <url><loc>${baseUrl}/eventos/cidade/${encodeURIComponent(slugify(cidade))}</loc><changefreq>daily</changefreq><priority>0.7</priority></url>\n`;
  });
  categoriasUnicas.forEach(categoria => {
    xml += `  <url><loc>${baseUrl}/eventos/categoria/${encodeURIComponent(slugify(categoria))}</loc><changefreq>daily</changefreq><priority>0.7</priority></url>\n`;
  });
  xml += '</urlset>';
  res.type('application/xml').send(xml);
});

app.get('*', (req, res) => {
  const idx = path.join(PUBLIC_DIR, 'index.html');
  if (fs.existsSync(idx)) return res.sendFile(idx);
  res.status(500).send('index.html não encontrado.');
});

// ── BACKUP AUTOMÁTICO ──
// Guarda uma cópia de segurança dos dados (usuários, eventos, pedidos, mensagens) todos os dias,
// numa subpasta separada dentro do mesmo Volume persistente. Mantém os últimos 7 dias, apagando
// backups mais antigos automaticamente. Isso é uma proteção adicional contra erro humano (por
// exemplo, apagar um evento sem querer) — não substitui um backup fora do Volume pra casos de
// perda total da infraestrutura, mas já cobre a maioria dos cenários do dia a dia.
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUP_RETENCAO_DIAS = 7;
function fazerBackup() {
  try {
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const pastaBackup = path.join(BACKUP_DIR, timestamp);
    fs.mkdirSync(pastaBackup, { recursive: true });
    const arquivosBackup = ['db.json', 'eventos.json', 'pedidos.json', 'mensagens.json'];
    arquivosBackup.forEach(arquivo => {
      const origem = path.join(DATA_DIR, arquivo);
      if (fs.existsSync(origem)) fs.copyFileSync(origem, path.join(pastaBackup, arquivo));
    });
    console.log(`[Backup] Cópia de segurança criada em ${timestamp}`);
    // Remove backups mais antigos que o período de retenção
    const pastas = fs.readdirSync(BACKUP_DIR).filter(n => fs.statSync(path.join(BACKUP_DIR, n)).isDirectory());
    const limiteMs = Date.now() - BACKUP_RETENCAO_DIAS * 24 * 60 * 60 * 1000;
    pastas.forEach(nome => {
      const caminho = path.join(BACKUP_DIR, nome);
      const stat = fs.statSync(caminho);
      if (stat.birthtimeMs < limiteMs) { fs.rmSync(caminho, { recursive: true, force: true }); console.log(`[Backup] Removido backup antigo: ${nome}`); }
    });
    // Envia uma cópia por e-mail também — diferente do backup acima (que fica no mesmo Volume),
    // isso garante uma cópia genuinamente FORA da infraestrutura do Railway. Se o Volume inteiro
    // falhar ou for perdido, essa cópia continua existindo na caixa de entrada do e-mail configurado.
    enviarBackupPorEmail(pastaBackup, arquivosBackup, timestamp).catch(e => console.error('[Backup] Erro ao enviar cópia por e-mail:', e.message));
  } catch (e) { console.error('[Backup] Erro ao criar cópia de segurança:', e.message); }
}

async function enviarBackupPorEmail(pastaBackup, arquivosBackup, timestamp) {
  const destinatario = SUPORTE_EMAIL || db.users.find(u => u.isAdmin)?.email;
  if (!destinatario || !RESEND_API_KEY) { console.log('[Backup] Envio por e-mail pulado — configure SUPORTE_EMAIL pra ativar essa camada extra de segurança.'); return; }
  const LIMITE_ANEXO_BYTES = 15 * 1024 * 1024; // ~15MB por arquivo — margem segura dentro do limite do Resend
  const attachments = [];
  let algumArquivoGrandeDemais = false;
  for (const arquivo of arquivosBackup) {
    const caminho = path.join(pastaBackup, arquivo);
    if (!fs.existsSync(caminho)) continue;
    const stat = fs.statSync(caminho);
    if (stat.size > LIMITE_ANEXO_BYTES) { algumArquivoGrandeDemais = true; console.error(`[Backup] Arquivo ${arquivo} grande demais pra anexar por e-mail (${stat.size} bytes) — considere configurar um backup em nuvem dedicado.`); continue; }
    attachments.push({ filename: arquivo, content: fs.readFileSync(caminho).toString('base64') });
  }
  if (!attachments.length) return;
  const html = `<div style="font-family:Arial,sans-serif;padding:20px"><h3>Backup automático — Lota</h3><p>Cópia de segurança gerada em ${timestamp}.</p>${algumArquivoGrandeDemais ? '<p style="color:#c00"><strong>Atenção:</strong> um ou mais arquivos ficaram grandes demais pra anexar por e-mail e não estão incluídos aqui. Considere configurar um backup em nuvem dedicado (ex: S3) além deste.</p>' : ''}<p style="font-size:12px;color:#666">Guarde este e-mail em um local seguro — ele contém dados sensíveis da plataforma.</p></div>`;
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${RESEND_API_KEY}` },
      body: JSON.stringify({ from: RESEND_FROM, to: destinatario, subject: `Backup automático — ${timestamp}`, html, attachments })
    });
    if (!r.ok) { const errBody = await r.text().catch(()=>''); console.error('[Backup] Resend recusou o e-mail de backup:', r.status, errBody); }
    else console.log(`[Backup] Cópia enviada por e-mail com sucesso para ${destinatario}`);
  } catch (e) { console.error('[Backup] Erro de rede ao enviar backup por e-mail:', e.message); }
}
setInterval(fazerBackup, 24 * 60 * 60 * 1000); // a cada 24 horas
setTimeout(fazerBackup, 60000); // primeiro backup 1 minuto após o servidor subir

// Verifica se um pedido pendente já foi realmente pago, consultando o provedor de pagamento direto
// — usado tanto pela limpeza de reservas expiradas quanto pela verificação proativa abaixo.
async function pedidoFoiPagoDeVerdade(pedido) {
  try {
    if (pedido.provedorPagamento === 'asaas' && ASAAS_API_KEY && pedido.mpPaymentId) {
      // Consulta o Checkout diretamente pelo status dele — sinal mais direto e confiável. Descobrimos
      // em produção que o filtro por "checkoutSession" (usado antes) às vezes não retorna resultado
      // mesmo com o pagamento já confirmado do lado do Asaas — por isso agora usamos o status do
      // próprio Checkout como fonte principal da verdade.
      const consultaCheckout = await asaasFetch(`/checkouts/${pedido.mpPaymentId}`);
      if (consultaCheckout.ok && consultaCheckout.data.status === 'PAID') return true;
      // Reforço: também tenta pelo filtro antigo, caso o Checkout já não exista mais como registro
      // ativo mas o pagamento gerado por ele ainda esteja rastreável dessa forma.
      const busca = await asaasFetch(`/payments?checkoutSession=${pedido.mpPaymentId}`);
      const pagamentoReal = (busca.ok && busca.data.data && busca.data.data[0]) || null;
      return !!(pagamentoReal && ['CONFIRMED', 'RECEIVED'].includes(pagamentoReal.status));
    } else if (pedido.provedorPagamento !== 'asaas' && MP_PLATFORM_TOKEN && pedido.mpPaymentId) {
      const payResp = await fetch(`${MP_API}/v1/payments/${pedido.mpPaymentId}`, { headers: { 'Authorization': `Bearer ${MP_PLATFORM_TOKEN}` } });
      const payData = await payResp.json().catch(() => ({}));
      return payResp.ok && payData.status === 'approved';
    }
  } catch (e) { console.error('Erro ao verificar pagamento:', e.message); }
  return false;
}

// ── VERIFICAÇÃO PROATIVA DE PAGAMENTOS PENDENTES ──
// Roda a cada 3 minutos: confere TODO pedido pendente (não só os que já expiraram) direto com o
// provedor de pagamento. Isso existe como uma segunda camada de segurança independente do webhook —
// se o webhook falhar ou atrasar por qualquer motivo, e o comprador fechar a página de confirmação
// sem esperar, esse job garante que o pedido seja reconhecido como pago em poucos minutos mesmo assim,
// sem depender de ninguém estar olhando a tela na hora.
setInterval(async () => {
  try {
    const agora = Date.now();
    let recuperados = 0;
    // Só confere pedidos com pelo menos 2 minutos de vida — dá tempo do webhook normal chegar primeiro,
    // evitando checagens desnecessárias em pedidos criados há poucos segundos.
    const candidatos = PEDIDOS.filter(p => p.status === 'pendente' && p.mpPaymentId && (agora - new Date(p.createdAt).getTime()) > 2 * 60000);
    if (candidatos.length > 0) console.log(`[Verificação proativa] Conferindo ${candidatos.length} pedido(s) pendente(s): ${candidatos.map(p => p.id).join(', ')}`);
    for (const pedido of candidatos) {
      // Try/catch em CADA pedido individualmente — um erro num pedido específico não pode derrubar
      // a verificação dos outros, nem (mais importante ainda) travar o processo inteiro do servidor.
      try {
        const pago = await pedidoFoiPagoDeVerdade(pedido);
        if (pago) {
          await processarPagamentoAprovado(pedido, pedido.mpPaymentId, PUBLIC_BASE_URL);
          recuperados++;
          console.log(`[Verificação proativa] Pedido ${pedido.id} confirmado como pago.`);
        } else {
          console.log(`[Verificação proativa] Pedido ${pedido.id} (provedor: ${pedido.provedorPagamento}, id externo: ${pedido.mpPaymentId}) ainda não confirmado.`);
        }
      } catch (e) { console.error(`[Verificação proativa] Erro ao verificar pedido ${pedido.id}:`, e.message); }
    }
    if (recuperados > 0) { persistPedidos(); console.log(`[Verificação proativa] ${recuperados} pedido(s) confirmado(s) que ainda não tinham sido reconhecidos automaticamente.`); }
  } catch (e) { console.error('[Verificação proativa] Erro geral na rotina:', e.message); }
}, 3 * 60000);

// Mesma ideia acima, mas pras recargas de saldo do bar — evita que uma recarga fique "pendente"
// pra sempre se o webhook falhar.
setInterval(async () => {
  const agora = Date.now();
  let confirmadas = 0;
  const candidatas = CONSUMOS_BAR.filter(c => c.tipo === 'recarga' && c.status === 'pendente' && c.paymentId && (agora - new Date(c.createdAt).getTime()) > 2 * 60000);
  for (const recarga of candidatas) {
    try {
      let pago = false;
      if (recarga.provedorPagamento === 'asaas' && ASAAS_API_KEY) {
        const busca = await asaasFetch(`/payments?checkoutSession=${recarga.paymentId}`);
        const pagamentoReal = (busca.ok && busca.data.data && busca.data.data[0]) || null;
        if (pagamentoReal && ['CONFIRMED', 'RECEIVED'].includes(pagamentoReal.status)) pago = true;
      } else if (MP_PLATFORM_TOKEN) {
        const payResp = await fetch(`${MP_API}/v1/payments/${recarga.paymentId}`, { headers: { 'Authorization': `Bearer ${MP_PLATFORM_TOKEN}` } });
        const payData = await payResp.json().catch(() => ({}));
        if (payResp.ok && payData.status === 'approved') pago = true;
      }
      if (pago) { recarga.status = 'pago'; confirmadas++; }
    } catch (e) { console.error('Erro ao verificar recarga pendente:', e.message); }
  }
  if (confirmadas > 0) { persistConsumosBar(); console.log(`[Verificação proativa] ${confirmadas} recarga(s) de bar confirmada(s).`); }
}, 3 * 60000);

// ── LIMPEZA DE RESERVAS EXPIRADAS ──
// Roda a cada 5 minutos: qualquer pedido "pendente" cujo prazo já passou tem uma ÚLTIMA checagem
// ao vivo com o provedor de pagamento antes de ser marcado como expirado — isso existe justamente
// pra evitar o problema de marcar como "expirado" um pedido que na verdade FOI pago (por exemplo,
// um PIX confirmado poucos minutos depois do prazo, ou um webhook que atrasou). Só libera a reserva
// de vaga de verdade se a checagem confirmar que não foi pago.
setInterval(async () => {
  try {
    const agora = Date.now();
    let liberados = 0, recuperados = 0;
    const candidatos = PEDIDOS.filter(p => p.status === 'pendente' && p.expiraEm && new Date(p.expiraEm).getTime() < agora);
    for (const pedido of candidatos) {
      try {
        const ev = EVENTOS.find(e => e.id === pedido.eventoId);
        const foiPago = await pedidoFoiPagoDeVerdade(pedido);

        if (foiPago) {
          await processarPagamentoAprovado(pedido, pedido.mpPaymentId, PUBLIC_BASE_URL);
          recuperados++;
        } else {
          pedido.status = 'expirado';
          if (ev) liberarReservaPedido(pedido, ev);
          liberados++;
        }
      } catch (e) { console.error(`[Limpeza] Erro ao processar pedido ${pedido.id}:`, e.message); }
    }
    if (liberados > 0 || recuperados > 0) {
      persistPedidos();
      console.log(`[Limpeza] ${liberados} reserva(s) expirada(s) liberada(s), ${recuperados} pedido(s) recuperado(s) numa última checagem antes de expirar.`);
    }
  } catch (e) { console.error('[Limpeza] Erro geral na rotina:', e.message); }
}, 5 * 60000);

// ── PROTEÇÃO GLOBAL CONTRA QUEDAS INESPERADAS ──
// Por padrão, o Node.js derruba o processo inteiro se algum erro não for capturado em algum lugar
// (por exemplo, dentro de uma rotina automática). Isso registra o erro no log em vez de deixar o
// servidor inteiro cair e reiniciar — o que explicava tanto pagamentos perdidos no meio do processo
// quanto instabilidade geral (incluindo envio de e-mail) sempre que algo desse errado.
process.on('unhandledRejection', (motivo) => {
  console.error('⚠️ Erro não tratado (unhandledRejection) — servidor continua rodando normalmente:', motivo);
});
process.on('uncaughtException', (erro) => {
  console.error('⚠️ Exceção não capturada (uncaughtException) — servidor continua rodando normalmente:', erro);
});

// Regrava usuários/pedidos com a ENCRYPTION_KEY atual (usado na rotação de chave — ver ENCRYPTION_KEY_OLD).
function reencriptarDados() {
  if (!ENCRYPTION_KEY || !ENCRYPTION_KEY_OLD) return;
  try {
    saveDB(db);
    const ok = persistPedidosSync();
    console.log(ok ? '✅ [Rotação de chave] reencriptação concluída — pode apagar ENCRYPTION_KEY_OLD das variáveis.' : '⚠️ [Rotação de chave] falhou ao regravar pedidos.');
  } catch (e) { console.error('[Rotação de chave] erro:', e.message); }
}
if (JWT_SECRET === 'role_dev_secret_change_in_prod') console.error('🚨 JWT_SECRET NÃO CONFIGURADO — o segredo padrão está no código público; qualquer pessoa pode forjar login. Configure JWT_SECRET agora.');

app.listen(PORT, () => {
  reencriptarDados();
  console.log(`\n🎟️  LOTA rodando na porta ${PORT}`);
  console.log(`   Mercado Pago: ${MP_PLATFORM_TOKEN ? '✅' : '❌'}`);
  console.log(`   Resend: ${RESEND_API_KEY ? '✅' : '❌'}\n`);
});

// ── REEMBOLSO AUTOMÁTICO DE SALDO CASHLESS NÃO USADO ──
// Roda a cada 6 horas: qualquer evento com sistema de bar ativo, que já terminou há pelo menos 24h
// (margem de segurança pra garantir que todo mundo já fechou a conta), tem o saldo não usado de
// cada ingresso devolvido automaticamente — como crédito na conta da plataforma, usável na próxima
// compra. Isso evita ter que estornar pagamento por pagamento direto no Mercado Pago/Asaas (que seria
// bem mais complexo, já que uma pessoa pode ter feito várias recargas diferentes ao longo do evento).
setInterval(async () => {
  try {
    const agora = Date.now();
    const margemHoras = 24 * 60 * 60 * 1000;
    let eventosProcessados = 0, pessoasReembolsadas = 0, valorTotalReembolsado = 0;

    for (const ev of EVENTOS) {
      try {
        if (!ev.barConfig?.ativo || ev.barSaldosReembolsados) continue;
        if (!ev.dataEvento) continue;
        const dataHoraEvento = new Date(`${ev.dataEvento}T${ev.horaEvento || '23:59'}:00`).getTime();
        if (isNaN(dataHoraEvento) || (agora - dataHoraEvento) < margemHoras) continue;

        const pedidosDoEvento = PEDIDOS.filter(p => p.eventoId === ev.id && p.status === 'pago');
        const codigosProcessados = new Set();
        for (const pedido of pedidosDoEvento) {
          for (const ticket of (pedido.tickets || [])) {
            try {
              if (ticket.cancelado || codigosProcessados.has(ticket.codigo)) continue;
              codigosProcessados.add(ticket.codigo);
              const { saldoCashless } = calcularContaBar(ev.id, ticket.codigo);
              if (saldoCashless <= 0) continue;

              const emailTitular = (ticket.titularEmail || pedido.comprador?.email || '').toLowerCase();
              // Bug corrigido: se algum usuário tivesse o e-mail ausente/nulo no banco, "u.email"
              // seria undefined e ".toLowerCase()" quebrava a rotina inteira sem proteção nenhuma.
              const conta = emailTitular ? db.users.find(u => (u.email || '').toLowerCase() === emailTitular) : null;
              if (conta) {
                conta.saldoCredito = Math.round(((conta.saldoCredito || 0) + saldoCashless) * 100) / 100;
                enviarEmailGenerico(conta.email,
                  `Saldo do bar devolvido — ${ev.nome}`,
                  `<div style="font-family:Arial,sans-serif;padding:20px"><h3>Você tinha saldo sobrando no bar de "${esc(ev.nome)}"</h3><p>Devolvemos <strong>R$ ${saldoCashless.toFixed(2)}</strong> como crédito na sua conta Lota — é só usar na sua próxima compra de ingresso.</p></div>`
                ).catch(e => console.error('[Reembolso Bar] Erro ao notificar:', e.message));
              }
              CONSUMOS_BAR.push({
                id: uuidv4(), eventoId: ev.id, ticketCodigo: ticket.codigo, tipo: 'consumo', modo: 'pre-pago',
                status: 'pago', valor: saldoCashless, itens: [{ produtoId: 'reembolso-automatico', nome: 'Reembolso automático (saldo não usado)', qtd: 1, precoUnit: saldoCashless }],
                operadorNome: 'Sistema (automático)', createdAt: new Date().toISOString()
              });
              pessoasReembolsadas++; valorTotalReembolsado += saldoCashless;
            } catch (e) { console.error(`[Reembolso Bar] Erro ao processar ingresso ${ticket.codigo}:`, e.message); }
          }
        }
        ev.barSaldosReembolsados = true;
        eventosProcessados++;
      } catch (e) { console.error(`[Reembolso Bar] Erro ao processar evento ${ev.id}:`, e.message); }
    }
    if (eventosProcessados > 0) {
      persistConsumosBar(); persistEventos(); saveDB(db);
      console.log(`[Reembolso Bar] ${eventosProcessados} evento(s) processado(s), ${pessoasReembolsadas} pessoa(s) reembolsada(s), total R$ ${valorTotalReembolsado.toFixed(2)}.`);
    }
  } catch (e) { console.error('[Reembolso Bar] Erro geral na rotina:', e.message); }
}, 6 * 60 * 60 * 1000);
