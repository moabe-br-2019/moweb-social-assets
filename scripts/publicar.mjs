/**
 * Publica no Instagram (@moweb.studio) os posts da fila cuja data já chegou.
 *
 * Roda no GitHub Actions (.github/workflows/publicar.yml), todo dia ao meio-dia
 * de Brasília. A API do Instagram não agenda: ela só publica na hora. O agendamento
 * é este cron lendo a pasta fila/.
 *
 * Estrutura de cada post:
 *   fila/<AAAA-MM-DD>-<slug>/
 *     post.json      {"data": "AAAA-MM-DD", "tipo": "reels" | "carrossel" | "imagem"}
 *     legenda.txt    até 2200 caracteres
 *     reels:     video.mp4 e, opcional, capa.jpg|capa.png
 *     carrossel: 01.jpg|01.mp4, 02.jpg|02.mp4 ... (2 a 10; imagem só JPEG, a API recusa PNG;
 *                vídeo MP4 H.264 de 3 a 60 s, pode misturar com imagem)
 *     imagem:    imagem.jpg
 *
 * Depois de publicar, grava publicado.json na pasta (com o link do post). Pasta com
 * publicado.json nunca é publicada de novo. O workflow commita esse arquivo mesmo
 * quando algum outro post falha, para não repostar o que já saiu.
 *
 * Post atrasado (cron que falhou num dia) sai na próxima execução.
 *
 * Variáveis: IG_ACCESS_TOKEN, IG_USER_ID. DRY_RUN=1 cria os containers e não publica.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const HOST = 'https://graph.instagram.com/v23.0';
const PAGES = 'https://moabe-br-2019.github.io/moweb-social-assets';
const FILA = 'fila';
const ensaio = process.env.DRY_RUN === '1';
const token = process.env.IG_ACCESS_TOKEN;
const usuario = process.env.IG_USER_ID;

if (!token || !usuario) {
  console.error('Faltam os secrets IG_ACCESS_TOKEN e/ou IG_USER_ID.');
  process.exit(1);
}

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

// Data de hoje no fuso de Brasília, no formato AAAA-MM-DD.
const hoje = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());

class ErroApi extends Error {}

async function api(caminho, params, metodo = 'POST') {
  const corpo = new URLSearchParams({ ...params, access_token: token });
  const url = metodo === 'GET' ? `${HOST}/${caminho}?${corpo}` : `${HOST}/${caminho}`;
  const r = await fetch(url, metodo === 'GET' ? {} : { method: 'POST', body: corpo });
  const j = await r.json();
  if (j.error) {
    const dica = j.error.code === 190 ? ' (token vencido ou inválido)' : '';
    throw new ErroApi(`API em ${caminho.split('?')[0]}: ${j.error.message}${dica}`);
  }
  return j;
}

async function noAr(url) {
  for (let i = 0; i < 24; i++) {
    if ((await fetch(url, { method: 'HEAD' })).status === 200) return;
    await esperar(5000);
  }
  throw new Error(`A mídia não respondeu 200 no GitHub Pages: ${url}`);
}

// A Meta processa a mídia de forma assíncrona; publicar antes de FINISHED falha.
// Espera até 15 min por container: com 6 min, um carrossel de 7 vídeos falhou em
// 07/12/2026 porque a Meta demorou mais que isso num item (que depois ficou FINISHED).
async function pronto(container) {
  for (let i = 0; i < 180; i++) {
    const { status_code, status } = await api(container, { fields: 'status_code,status' }, 'GET');
    if (status_code === 'FINISHED') return;
    if (status_code === 'ERROR' || status_code === 'EXPIRED') {
      throw new Error(`Container ${container} com status ${status_code}: ${status ?? ''}`);
    }
    await esperar(5000);
  }
  throw new Error(`Container ${container} não ficou pronto em 15 minutos.`);
}

async function container(pasta, post, legenda) {
  const arquivos = readdirSync(join(FILA, pasta));
  const url = (nome) => `${PAGES}/${FILA}/${pasta}/${nome}`;

  if (post.tipo === 'reels') {
    if (!arquivos.includes('video.mp4')) throw new Error('Reels sem video.mp4.');
    const capa = arquivos.find((a) => /^capa\.(jpe?g|png)$/i.test(a));
    await noAr(url('video.mp4'));
    const params = { media_type: 'REELS', video_url: url('video.mp4'), caption: legenda, share_to_feed: 'true' };
    if (capa) {
      await noAr(url(capa));
      params.cover_url = url(capa);
    }
    const { id } = await api(`${usuario}/media`, params);
    await pronto(id);
    return id;
  }

  if (post.tipo === 'imagem') {
    if (!arquivos.includes('imagem.jpg')) throw new Error('Post de imagem sem imagem.jpg.');
    await noAr(url('imagem.jpg'));
    const { id } = await api(`${usuario}/media`, { image_url: url('imagem.jpg'), caption: legenda });
    await pronto(id);
    return id;
  }

  if (post.tipo === 'carrossel') {
    const itens = arquivos.filter((a) => /^\d+\.(jpg|mp4)$/.test(a)).sort();
    if (itens.length < 2 || itens.length > 10) {
      throw new Error(`Carrossel precisa de 2 a 10 itens 01.jpg|01.mp4..; achei ${itens.length}.`);
    }
    const filhos = [];
    for (const item of itens) {
      await noAr(url(item));
      const params = item.endsWith('.mp4')
        ? { media_type: 'VIDEO', video_url: url(item), is_carousel_item: 'true' }
        : { image_url: url(item), is_carousel_item: 'true' };
      const { id } = await api(`${usuario}/media`, params);
      await pronto(id);
      filhos.push(id);
    }
    const { id } = await api(`${usuario}/media`, {
      media_type: 'CAROUSEL',
      children: filhos.join(','),
      caption: legenda,
    });
    await pronto(id);
    return id;
  }

  throw new Error(`Tipo desconhecido: ${post.tipo}`);
}

if (!existsSync(FILA)) {
  console.log('Fila vazia.');
  process.exit(0);
}

const pendentes = readdirSync(FILA, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !existsSync(join(FILA, d.name, 'publicado.json')))
  .map((d) => ({ pasta: d.name, post: JSON.parse(readFileSync(join(FILA, d.name, 'post.json'), 'utf8')) }))
  .sort((a, b) => a.post.data.localeCompare(b.post.data) || a.pasta.localeCompare(b.pasta));

const devidos = pendentes.filter((p) => p.post.data <= hoje);
console.log(`hoje: ${hoje} | pendentes na fila: ${pendentes.length} | para publicar agora: ${devidos.length}`);
for (const p of pendentes.filter((p) => p.post.data > hoje)) console.log(`  agendado: ${p.post.data} ${p.pasta}`);

if (devidos.length) {
  const { username } = await api('me', { fields: 'username' }, 'GET');
  console.log(`conta: @${username}`);
}

let falhas = 0;
for (const { pasta, post } of devidos) {
  try {
    const legenda = readFileSync(join(FILA, pasta, 'legenda.txt'), 'utf8').trim();
    if (legenda.length > 2200) throw new Error(`Legenda com ${legenda.length} caracteres (limite 2200).`);
    const id = await container(pasta, post, legenda);
    if (ensaio) {
      console.log(`dry-run ok: ${pasta} (container ${id} pronto, nada publicado)`);
      continue;
    }
    const { id: midia } = await api(`${usuario}/media_publish`, { creation_id: id });
    const { permalink } = await api(midia, { fields: 'permalink' }, 'GET');
    writeFileSync(
      join(FILA, pasta, 'publicado.json'),
      JSON.stringify({ em: new Date().toISOString(), midia, permalink }, null, 2) + '\n',
    );
    console.log(`publicado: ${pasta} -> ${permalink}`);
  } catch (e) {
    falhas++;
    console.error(`FALHOU: ${pasta}: ${e.message}`);
  }
}

// Saída com erro deixa a execução vermelha, e o GitHub manda e-mail de falha.
if (falhas) process.exit(1);
