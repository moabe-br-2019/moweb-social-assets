/**
 * Publica no LinkedIn (perfil pessoal do Moabe) os posts da fila-linkedin/ cuja data chegou.
 *
 * Roda no GitHub Actions (.github/workflows/publicar-linkedin.yml), todo dia ao meio-dia de
 * Brasília. Escopo separado do Instagram: pasta, workflow, secrets e concurrency próprios.
 * A API do LinkedIn não agenda; o agendamento é este cron lendo a pasta.
 *
 * Estrutura de cada post:
 *   fila-linkedin/<AAAA-MM-DD>-<slug>/
 *     post.json        {"data": "AAAA-MM-DD"}
 *     texto.txt        corpo do post, sem link (até 3000 caracteres)
 *     comentario.txt   opcional: primeiro comentário, onde vai o link
 *     imagem.jpg       opcional: imagem do post (1200x627 no feed), sempre com alt.txt
 *     alt.txt          texto alternativo da imagem
 *
 * publicado.json é gravado assim que o post sai, ANTES do comentário: se o comentário falhar,
 * o post não pode sair de novo. Nesse caso o publicado.json leva "comentario": "falhou" e a
 * execução fica vermelha (e-mail do GitHub) para o comentário ser colado à mão.
 *
 * Variáveis: LINKEDIN_ACCESS_TOKEN, LINKEDIN_PERSON_URN. DRY_RUN=1 valida e não publica.
 * Este repositório é PÚBLICO e os logs também: nunca imprima o token.
 *
 * O código da API é o mesmo de scripts/social/linkedin-publicar.mjs no moweb_astro.
 * Correção numa pegadinha da API vale para os dois.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const API = 'https://api.linkedin.com/rest';
const API_LEGADA = 'https://api.linkedin.com/v2';
// O LinkedIn só aceita versões dos últimos ~12 meses. Vencida, a API devolve HTTP 426
// NONEXISTENT_VERSION. Atualize para um AAAAMM recente.
const VERSAO = '202606';
const FILA = 'fila-linkedin';
// Caracteres reservados do formato "Little Text". O '#' fica de fora: escapado, a hashtag
// deixa de ser hashtag.
const RESERVADOS = new Set('\\|{}[]()<>@*_~');

const ensaio = process.env.DRY_RUN === '1';
const hoje = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const escapar = (texto) => [...texto].map((c) => (RESERVADOS.has(c) ? `\\${c}` : c)).join('');

// Sobe a imagem pela Images API: initializeUpload devolve uploadUrl, e os bytes vão por PUT.
async function subirImagem(caminho, token, dono) {
  const res = await requisitar(`${API}/images?action=initializeUpload`, token, {
    initializeUploadRequest: { owner: dono },
  });
  const { value } = await res.json();
  const put = await fetch(value.uploadUrl, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}` },
    body: readFileSync(caminho),
  });
  if (!put.ok) throw new Error(`Upload da imagem falhou: HTTP ${put.status} ${(await put.text()).slice(0, 300)}`);
  return value.image;
}

async function requisitar(url, token, payload, { legada = false } = {}) {
  const headers = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    'x-restli-protocol-version': '2.0.0',
  };
  // O endpoint legado não leva LinkedIn-Version.
  if (!legada) headers['linkedin-version'] = VERSAO;
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
  if (!res.ok) {
    const dica =
      res.status === 401 ? ' (token vencido ou revogado: gere outro com linkedin-auth.mjs no moweb_astro)'
      : res.status === 426 ? ` (versão ${VERSAO} expirou: atualize VERSAO)`
      : '';
    throw new Error(`HTTP ${res.status} em ${url.replace(/\?.*/, '')}${dica}: ${(await res.text()).slice(0, 300)}`);
  }
  return res;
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
if (!devidos.length) process.exit(0);

const token = process.env.LINKEDIN_ACCESS_TOKEN;
let pessoa = process.env.LINKEDIN_PERSON_URN;
if (!token || !pessoa) {
  console.error('Faltam os secrets LINKEDIN_ACCESS_TOKEN e/ou LINKEDIN_PERSON_URN.');
  process.exit(1);
}
if (!pessoa.startsWith('urn:li:person:')) pessoa = `urn:li:person:${pessoa}`;

let falhas = 0;
for (const { pasta, post } of devidos) {
  const dir = join(FILA, pasta);
  try {
    const texto = readFileSync(join(dir, 'texto.txt'), 'utf8').trim();
    const comentario = existsSync(join(dir, 'comentario.txt'))
      ? readFileSync(join(dir, 'comentario.txt'), 'utf8').trim()
      : null;
    const imagem = existsSync(join(dir, 'imagem.jpg')) ? join(dir, 'imagem.jpg') : null;
    const alt = existsSync(join(dir, 'alt.txt')) ? readFileSync(join(dir, 'alt.txt'), 'utf8').trim() : null;
    if (imagem && !alt) throw new Error('imagem.jpg sem alt.txt.');
    if (/https?:\/\//.test(texto)) throw new Error('Link no corpo do post; ele vai no comentario.txt.');
    if (texto.length > 3000) throw new Error(`Post com ${texto.length} caracteres (limite 3000).`);
    if (ensaio) {
      console.log(`dry-run ok: ${pasta} (${texto.length} caracteres${comentario ? ', com comentário' : ''}${imagem ? ', com imagem' : ''})`);
      continue;
    }

    const imagemUrn = imagem ? await subirImagem(imagem, token, pessoa) : null;
    const res = await requisitar(`${API}/posts`, token, {
      author: pessoa,
      commentary: escapar(texto),
      ...(imagemUrn && { content: { media: { id: imagemUrn, altText: alt } } }),
      visibility: 'PUBLIC',
      distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
      lifecycleState: 'PUBLISHED',
      isReshareDisabledByAuthor: false,
    });
    const urn = res.headers.get('x-restli-id');
    if (!urn) throw new Error('Post criado, mas sem URN no header x-restli-id. Confira o perfil antes de reagendar.');
    const link = `https://www.linkedin.com/feed/update/${urn}/`;
    const registro = { em: new Date().toISOString(), urn, link, comentario: comentario ? 'pendente' : 'nenhum' };
    const gravar = () => writeFileSync(join(dir, 'publicado.json'), JSON.stringify(registro, null, 2) + '\n');
    gravar();
    console.log(`publicado: ${pasta} -> ${link}`);

    if (comentario) {
      // Endpoint LEGADO /v2/, nunca o /rest/: o versionado devolve 403 ACCESS_DENIED
      // (partnerApiSocialActions) para app sem acesso de parceiro.
      try {
        await requisitar(
          `${API_LEGADA}/socialActions/${encodeURIComponent(urn)}/comments`,
          token,
          { actor: pessoa, object: urn, message: { text: comentario } },
          { legada: true },
        );
        registro.comentario = 'ok';
        gravar();
        console.log('  primeiro comentário publicado');
      } catch (e) {
        registro.comentario = 'falhou';
        gravar();
        throw new Error(`O POST ESTÁ NO AR, MAS O COMENTÁRIO FALHOU. Cole à mão o ${dir}/comentario.txt em ${link}. ${e.message}`);
      }
    }
  } catch (e) {
    falhas++;
    console.error(`FALHOU: ${pasta}: ${e.message}`);
  }
}

// Saída com erro deixa a execução vermelha, e o GitHub manda e-mail de falha.
if (falhas) process.exit(1);
