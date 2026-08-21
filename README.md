# Conciliador de extratos bancários

Conciliação entre o extrato do banco (OFX/CSV) e a planilha de controle do próprio
usuário. Aponta o que não bate: lançamento só no banco, lançamento só no controle,
duplicado, e parcelas que somam um débito único.

**Não há integração com API de banco.** O usuário exporta o extrato do app do banco
dele e sobe o arquivo. Essa decisão é deliberada — ver [Decisões](#decisões).

---

## Stack

| Camada | Escolha | Motivo |
|---|---|---|
| Runtime | Node 24 + TypeScript (strict) | Tipagem no boundary de arquivo, que é onde o dado sujo entra |
| HTTP | Fastify | Hooks de segurança, rate limit e cookie assinado |
| Senha | argon2id (`@node-rs/argon2`) | KDF com custo de memória, não hash rápido |
| 2FA | TOTP próprio sobre `node:crypto` | RFC 6238 é HMAC-SHA1; sem dependência no caminho de auth |
| Front | HTML/CSS/JS puro em `public/` | Escopo do projeto é o back-end; tela existe para operar o fluxo |
| Parsers | OFX/CSV próprios, XLSX via `exceljs` | Sem parser XML no processo — XXE deixa de ter superfície |
| Export | `exceljs` (XLSX) e `pdfkit` (PDF) | JS puro, sem binário nativo |
| ORM | Prisma 7 | Migration reversível, query parametrizada por padrão |
| Banco | PostgreSQL 17 | `NUMERIC` exato para dinheiro, `Timestamptz`, constraint forte |
| Testes | Vitest | — |

Postgres roda em container, mas a aplicação não sabe disso: o alvo é definido só
por `DATABASE_URL`. Local, container ou nuvem são o mesmo código.

---

## Rodando o sistema inteiro

Pré-requisitos: **Node 22+**, **Docker Desktop rodando** e a porta `5433` livre.
Todos os comandos são executados na raiz do projeto.

### 1. Configuração (só na primeira vez)

```bash
npm install
cp .env.example .env
```

Gere os quatro segredos e cole no `.env` (`DB_SUPERUSER_PASSWORD`, `DB_OWNER_PASSWORD`,
`DB_APP_PASSWORD`, `ENCRYPTION_KEY`, `COOKIE_SECRET`):

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

`ENCRYPTION_KEY` precisa decodificar para **exatamente 32 bytes** — o boot recusa chave
de outro tamanho em vez de derivar silenciosamente uma cifra fraca. Depois ajuste
`DATABASE_URL`, `MIGRATION_DATABASE_URL` e `SHADOW_DATABASE_URL` com as senhas que você
acabou de gerar.

### 2. Subir banco + schema + hardening

```bash
npm run setup
```

Um comando, três etapas: `db:up` (Postgres no container) → `db:deploy` (migrations com o
role owner) → `db:harden` (revoga DDL do runtime e trava `audit_log` como append-only).

O hardening **não é opcional**: sem ele a aplicação roda com privilégio demais e o boot
avisa. Rode de novo toda vez que aplicar uma migration nova.

### 3. Ligar a aplicação

```bash
npm run dev
```

Sobe em `http://localhost:3000` com recarga automática. Abra no navegador — a tela de
login é a raiz do site. Para produção seria `npm run build && npm start`, mas **produção
é recusada no boot** enquanto não houver driver SMTP (ver Dívida conhecida).

Nesta etapa nenhum e-mail sai de verdade. Para pegar o link de confirmação de conta,
suba com o driver de arquivo:

```bash
# Windows (PowerShell)
$env:MAIL_DRIVER="arquivo"; npm run dev
# Linux / macOS / Git Bash
MAIL_DRIVER=arquivo npm run dev
```

Os e-mails viram arquivos `.eml` em `tmp/emails/` — abra o mais recente e clique no link.

### 4. Criar a primeira conta

Pela tela: **Criar conta** → confirme pelo link do `.eml` → volte e entre → a tela do 2FA
mostra uma chave em base32 → cadastre no app autenticador (Google Authenticator, Aegis,
1Password) usando *"inserir chave manualmente"* → digite o código de 6 dígitos → **anote os
10 códigos de recuperação**, eles aparecem uma única vez.

Sem celular à mão, gere o código no terminal:

```bash
npm run totp -- seu-email@exemplo.com
```

### 5. Conferir que está tudo de pé

```bash
npm test          # 60 testes: fluxo completo + caminho negativo
npm run typecheck # tsc --noEmit
```

### 6. Manutenção

```bash
npm run db:backup   # dump + restore de verificação + retenção de 14 dias
npm run db:purgar   # sessão/token vencidos e auditoria além da retenção (LGPD)
npm run db:studio   # inspecionar o banco pelo navegador
npm run db:down     # derruba o container (os dados ficam no volume)
```

### Todos os comandos

| Comando | O que faz |
|---|---|
| `npm run setup` | `db:up` + `db:deploy` + `db:harden` de uma vez |
| `npm run dev` | Aplicação em modo desenvolvimento (recarga automática) |
| `npm run build` / `npm start` | Compila para `dist/` e executa o build |
| `npm run totp -- <email>` | Código TOTP atual da conta, sem precisar do celular |
| `npm run db:up` / `db:down` | Sobe / derruba o Postgres |
| `npm run db:migrate` | Migration em dev (role `conciliador_owner`, precisa de terminal interativo) |
| `npm run db:deploy` | Aplica migrations sem prompt — o que o `setup` usa |
| `npm run db:harden` | Hardening pós-migration — rodar **sempre** depois de migrar |
| `npm run db:backup` | Dump + **restore de verificação** + retenção |
| `npm run db:purgar` | Expurga sessão/token vencidos e auditoria além da retenção |
| `npm run db:studio` | Prisma Studio |
| `npm run db:reset` | **Destrutivo**: derruba e recria o banco de desenvolvimento |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Vitest |

### Quando algo não sobe

| Sintoma | Causa provável |
|---|---|
| `EADDRINUSE ... :3000` | Já existe uma instância rodando. Feche-a ou use `PORT=3001 npm run dev` |
| `Configuracao invalida: ENCRYPTION_KEY` | A chave não decodifica para 32 bytes — gere de novo |
| `origem nao permitida` (403) | Está abrindo por um host que não é `APP_URL`. Use `localhost` ou declare em `ORIGENS_EXTRA` |
| `identificador ou senha invalidos` | Credencial errada mesmo. A resposta é igual para conta inexistente, de propósito |
| `confirme seu e-mail antes de entrar` (403) | Falta clicar no link do `.eml` em `tmp/emails/` |
| `conta temporariamente bloqueada` (423) | Rajada de senha errada. Espere `BLOQUEIO_JANELA_MINUTOS` |
| `muitas requisicoes` (429) | Rate limit por IP. Espere a janela ou ajuste `RATE_LIMIT_AUTH_MAX` em dev |
| Boot avisa `runtime tem CREATE no schema` | Faltou `npm run db:harden` |
| Container não sobe | Docker Desktop fechado, ou porta `5433` ocupada (`DB_PORT` muda isso) |

---

## Segurança do banco — as 4 camadas

Cada camada é um controle concreto e verificável, não um conceito.

### 1. Rede
Postgres publicado apenas em `127.0.0.1:5433` (`docker-compose.yml`). Sem o bind em
loopback, o Docker publica em `0.0.0.0` e cria regra de NAT que **contorna o firewall
do Windows** — o banco ficaria alcançável na LAN.

### 2. Autorização — três identidades separadas
| Role | Uso | Privilégio |
|---|---|---|
| `postgres` | administração manual | superuser |
| `conciliador_owner` | só `prisma migrate` | DDL no schema |
| `conciliador_app` | runtime da aplicação | só DML |

Criadas em `docker/initdb/01-roles.sh`. A aplicação **nunca** conecta com DDL: se uma
SQL injection passar, o pior caso fica contido em DML — `DROP TABLE` não é alcançável.

A separação vive em dois lugares: `prisma.config.ts` (migration, owner) e
`src/db/prisma.ts` (runtime, app). São variáveis de ambiente diferentes de propósito.

`src/index.ts` verifica em runtime se o role de app perdeu `CREATE` e avisa se não.

### 3. Criptografia
- Senha: **argon2id** (Etapa 2). Nunca SHA puro, mesmo com salt.
- Coluna sensível (segredo TOTP): **AES-256-GCM**, nonce único por operação,
  armazenada em `Bytes`.
- Chave de 32 bytes em `ENCRYPTION_KEY`, validada no boot — chave curta é rejeitada
  em vez de derivar silenciosamente uma cifra fraca.
- TLS em trânsito.

### 4. Auditoria e alerta
`audit_log` é **append-only**: `npm run db:harden` revoga `UPDATE`, `DELETE` e
`TRUNCATE` do role de runtime. Nem a própria aplicação reescreve a trilha — trilha
que o atacante pode editar não vale como evidência.

Gatilhos de alerta (configuráveis no `.env`):

| Gatilho | Default |
|---|---|
| Falhas de login por conta / janela | 5 |
| Falhas de login por IP / janela | 20 |
| Janela de observação | 15 min |

Sem `ALERTA_WEBHOOK_URL`, o alerta vai só para o log.

---

## Autenticação (Etapa 2)

### Fluxo

```
registro ──▶ e-mail com link ──▶ /auth/verificar-email
                                        │
                                        ▼
login (e-mail OU usuário + senha) ──▶ SESSÃO PARCIAL (10 min, não dá acesso)
                                        │
                        ┌───────────────┴───────────────┐
                 2FA não configurado              2FA ativo
                        │                               │
              /auth/2fa/setup                  /auth/2fa/verificar
              /auth/2fa/ativar                 /auth/2fa/recuperacao
                        └───────────────┬───────────────┘
                                        ▼
                            SESSÃO COMPLETA (token rotacionado)
```

### Rotas

| Método | Rota | Sessão exigida | Resposta |
|---|---|---|---|
| POST | `/auth/registro` | — | 202 sempre (não revela se o e-mail existe) |
| GET | `/auth/verificar-email?token=` | — | 200 / 400 |
| POST | `/auth/login` | — | 200 + cookie parcial, 401, 403, 423 |
| POST | `/auth/2fa/setup` | parcial | segredo base32 + URI `otpauth://` |
| POST | `/auth/2fa/ativar` | parcial | 10 códigos de recuperação + cookie completo |
| POST | `/auth/2fa/verificar` | parcial | cookie completo |
| POST | `/auth/2fa/recuperacao` | parcial | cookie completo, queima o código |
| POST | `/auth/logout` | parcial ou completa | 204 |
| GET | `/auth/eu` | completa | dados da conta |
| POST | `/auth/senha/esqueci` | — | 202 sempre |
| POST | `/auth/senha/redefinir` | — | 200 / 400, derruba todas as sessões |

Contrato de erro único: `{ "erro": "..." }`. Validação de payload devolve
`{ "erro": "dados invalidos", "campos": [...] }` — regra de formato é do cliente,
não detalhe interno.

### Tela

Front mínimo servido pelo próprio Fastify (`@fastify/static`, pasta `public/`):

| Arquivo | Papel |
|---|---|
| `index.html` | Login (e-mail **ou** usuário) + botão de cadastro |
| `cadastro.html` | Nome, usuário, e-mail, senha e confirmação |
| `dois-fatores.html` | Descobre sozinha se é ativação (mostra a chave) ou verificação; tem caminho de código de recuperação |
| `painel.html` | Conta autenticada, criação de conciliação e lista do histórico |
| `conciliacao.html` | Importar os dois arquivos, processar, ver divergências, exportar e comparar |

Decisões que valem registro:

- **Mesma origem da API, não é comodidade**: o cookie é `SameSite=Strict`; front hospedado
  em outro domínio jamais receberia a sessão.
- **Apelido de loopback conta como mesma origem fora de produção.** `localhost:3000` e
  `127.0.0.1:3000` são a mesma aplicação; barrar um deles não protege ninguém e faz a
  própria tela parecer um site atacante. Em produção a lista é só `APP_URL` mais o que
  `ORIGENS_EXTRA` declarar.
- **Sem framework e sem CDN.** A CSP é `default-src 'none'` com `'self'` só no que a tela
  usa — host externo esbarra nela de propósito.
- **Sem `<script>` inline e sem `unsafe-inline`.** Script inline é o que transforma XSS em
  execução; por isso todo JS vive em `/js/*.js`.
- **Nenhum estado de auth no JavaScript.** Sessão é cookie `httpOnly`: a tela não lê o token,
  não guarda nada em `localStorage` e não decide autorização — obedece ao 401/403 do servidor.
- **A tela não conta o que a API esconde**: o cadastro exibe o mesmo 202 havendo conta ou não.
  Dizer "conta criada" reintroduziria na interface a enumeração que a API fechou.
- Conteúdo de resposta entra por `textContent`, nunca `innerHTML`.
- **As três ações do painel clicam.** Botão morto não explica nada — o usuário não sabe se
  travou ou se ainda não foi feito. Clicando, a tela diz o que a função vai fazer e o que
  falta para ela existir.

Aresta conhecida: o link de confirmação de e-mail cai em `GET /auth/verificar-email`, que
responde **JSON** — o navegador mostra o texto cru em vez de uma página. Funciona, mas é feio.

### Decisões

- **Senha: argon2id**, 19 MiB / 2 iterações / paralelismo 1 (OWASP 2024). Política:
  12+ caracteres, com letra e caractere especial, normalizada em NFKC, teto de 128
  (argon2 processa a senha inteira — senha de 1 MB seria DoS barato).
- **TOTP implementado no projeto**, conferido contra os vetores do RFC 6238. Não há
  primitiva escrita à mão: é `createHmac("sha1")` mais o truncamento dinâmico do RFC.
- **Anti-replay de TOTP**: o passo consumido é gravado em `audit_log` (append-only) e
  recusado na segunda apresentação. Sem isso, código interceptado vale 30 segundos.
- **Sessão em dois estágios**: parcial (pré-2FA, TTL curto, só abre as rotas de 2FA) e
  completa. Promover **rotaciona** o token — o identificador visto antes do 2FA morre
  (session fixation).
- **Cookie**: `httpOnly`, `SameSite=Strict`, assinado, `Secure` em produção. CSRF tem
  segunda barreira: requisição mutante com `Origin` de outro site é recusada.
- **Enumeração de conta fechada nos três pontos**: registro, login e reset respondem
  igual havendo conta ou não — e gastam o mesmo tempo de CPU (hash de descarte no
  caminho "não existe"). Mensagem igual com tempo diferente ainda enumera.
- **Bloqueio ≠ alerta**: 5 falhas na janela alertam; 10 bloqueiam. O bloqueio só é
  revelado **depois** de a senha conferir — antes disso seria um oráculo de
  "esta conta existe e está sob ataque". A contagem zera no último login bem-sucedido.
- **Fail closed em toda checagem**: se a consulta de bloqueio falhar, o acesso é negado;
  se a auditoria do 2FA não gravar, a sessão não é promovida; cookie com assinatura
  inválida é tratado como ausente.

### Retenção (LGPD)

`audit_log` guarda e-mail em `alvo`. `npm run db:purgar` apaga a trilha além de
`RETENCAO_AUDITORIA_DIAS` (365 por padrão) e as sessões/tokens mortos há mais de
`RETENCAO_SESSAO_DIAS`. O DELETE da trilha sai pelo **owner** via psql, nunca pela
aplicação: o runtime continua sem conseguir apagar evidência, mesmo comprometido.

---

## Conciliação (Etapas 3, 4 e 5)

### Fluxo

```
criar conciliação ──▶ importar extrato (BANCO) ──┐
                                                 ├──▶ processar ──▶ relatório
                      importar controle (CONTROLE)┘                    │
                                                          ┌────────────┼────────────┐
                                                       XLSX          PDF      comparar com
                                                                              a anterior
```

### Rotas (todas exigem sessão completa e filtram por dono)

| Método | Rota | O que faz |
|---|---|---|
| POST | `/api/conciliacoes` | Cria; aceita tolerâncias e score mínimo |
| GET | `/api/conciliacoes` | Lista as do usuário (50 mais recentes) |
| POST | `/api/conciliacoes/:id/arquivos` | Upload multipart com campo `origem=BANCO\|CONTROLE` |
| POST | `/api/conciliacoes/:id/processar` | Roda o motor e devolve o relatório |
| GET | `/api/conciliacoes/:id` | Relatório |
| GET | `/api/conciliacoes/:id/export.xlsx` | Planilha com abas por categoria |
| GET | `/api/conciliacoes/:id/export.pdf` | Relatório de leitura |
| GET | `/api/conciliacoes/:id/comparar` | Variação contra a conciliação concluída anterior |
| GET | `/api/formatos` | Formatos aceitos pelo registry de parsers |

### Parsers — o ponto plugável

`src/parsers/registro.ts` escolhe o parser pelo **conteúdo**, nunca pela extensão. Suporta
OFX 1.x (SGML), OFX 2.x (XML), CSV e XLSX. Um banco novo com CSV esquisito normalmente não
exige parser novo: basta um apelido de coluna em `src/parsers/colunas.ts`.

Decisões que valem registro:

- **Sem biblioteca de XML.** O OFX é varrido como texto marcado, e `<!DOCTYPE` / `<!ENTITY`
  são recusados na entrada. XXE não é mitigado por configuração — não existe processador de
  entidade no caminho. De quebra, o mesmo tokenizador lê o SGML do OFX 1.x, que tem tag sem
  fechamento e derrubaria um parser XML estrito.
- **CSV escrito no projeto.** Extrato brasileiro vem com `;`, título antes da tabela, rodapé
  de saldo depois dela e valor `1.234,56`. Biblioteca genérica engasga ou — pior — aceita e
  devolve número errado.
- **Dinheiro nunca vira `number`.** Texto → string decimal → centavos inteiros. Toda
  comparação do motor é em inteiro; `0.1 + 0.2 !== 0.3` invalidaria a conciliação.
- **Data ambígua (`03/04/2026`) é lida como DD/MM.** Público brasileiro. E `31/02` é
  recusada em vez de virar 03/03 em silêncio, como o `Date` do JS faria.
- **Encoding detectado.** CSV e OFX salvos em windows-1252 são lidos como tal — acento
  quebrado muda a descrição normalizada e estraga o matching.
- **Linha de origem preservada.** O número reportado é o do arquivo real (linhas vazias
  contam), porque é ele que o usuário vai procurar.

### Motor de matching

Função **pura** (`src/conciliacao/matching.ts`): entra lista, sai resultado. Sem banco, sem
relógio, sem sorteio — conciliação que muda de resposta entre execuções não serve para
conferir dinheiro.

| Tipo | Critério |
|---|---|
| `EXATO` | Mesmo dia, mesmo centavo, descrição equivalente (similaridade ≥ 0,90) |
| `TOLERANCIA` | Dentro de D±N dias e/ou da folga de valor configurada |
| `FUZZY` | Descrição com grafia diferente, acima do score mínimo |
| `PARCELADO` | N lançamentos do controle somando 1 débito do banco (subset-sum limitado) |

- **Similaridade combina duas medidas** e fica com a maior: Jaccard de palavras pega
  reordenação; Levenshtein normalizado pega erro de digitação. Cada uma sozinha reprova
  casos legítimos que a outra aprova.
- **Guloso com desempate determinístico**, não atribuição ótima (Húngaro, O(n³)). Para
  extrato, o par forte é óbvio; o que importa é sair igual toda vez.
- **Índice por valor e por dia.** A geração ingênua de candidatos é O(n·m) — com o teto de
  50 mil linhas, bilhões de comparações com Levenshtein no meio. Busca binária na faixa
  `[valor−tol, valor+tol]` e balde por dia derrubam isso: **5.000 × 5.000 conciliam em
  ~120 ms** (teste de volume na suíte).
- **Débito não casa com crédito**, mesmo com valor absoluto igual.
- **Duplicata é resultado, não erro**: o repetido da mesma origem é reportado, não descartado.

### Segurança do upload

| Risco | Tratamento |
|---|---|
| Tipo forjado pela extensão | Detecção por conteúdo/magic bytes; `.xlsx` exige assinatura ZIP |
| Arquivo gigante | `UPLOAD_MAX_BYTES` aplicado pelo multipart **antes** do parser; `truncated` vira 413 |
| Zip bomb (XLSX) | Teto de linhas cortando a leitura, não só o tamanho comprimido |
| XXE (OFX 2.x) | Sem processador de XML; `DOCTYPE`/`ENTITY` recusados |
| Fórmula no XLSX lido | Fórmula nunca é avaliada — usa-se o resultado em cache |
| **Fórmula no XLSX exportado** | Texto começando com `= + - @` recebe apóstrofo: vira texto, não fórmula executada no Excel de quem abrir |
| IDOR | Toda query filtra por `userId`; id de outro dono responde **404**, não 403 |
| Download hostil | `Content-Disposition: attachment` e nome de arquivo sanitizado |
| DoS por export | Rate limit próprio (30/janela) nas rotas de XLSX e PDF |

## Backup

`npm run db:backup` faz dump em formato custom, **restaura num banco descartável** e
confere que as tabelas voltaram. Se o restore falhar, o script sai com erro e o dump
é marcado como não confiável. Backup que nunca foi restaurado é um arquivo, não um
backup.

Retenção: 14 dias. Agendar diariamente (Agendador de Tarefas / cron).

Réplica de leitura para alta disponibilidade **não está implementada** — custa
infraestrutura e não muda nada no código. Ponto de evolução consciente.

---

## Modelo de dados

Decisões que valem registro:

- **Sem CPF.** LGPD, princípio da necessidade: a conciliação não usa CPF para nada.
  Não coletar elimina cifragem de coluna, índice cego para busca e política de
  retenção — uma pilha inteira de trabalho que some por não existir o dado.
- **Dinheiro em `Decimal(14,2)`, nunca float.** Erro de arredondamento binário
  invalida a conciliação inteira.
- **`hashDedup` não é `UNIQUE`.** Duplicata é um *resultado* do relatório; precisa
  ser gravada para poder ser reportada.
- **`MatchItem` é tabela de junção** porque `PARCELADO` é N:1 — vários lançamentos do
  controle para um do banco. Dois campos FK em `Match` não modelariam isso.
- **`AuditLog.userId` é `SetNull`, não `Cascade`.** Excluir a conta não pode apagar a
  evidência de um incidente.
- **Sessão opaca, não JWT.** Revogável na hora: logout, troca de senha e detecção de
  invasão matam a sessão no banco. JWT só expira.

---

## Decisões

### Por que não há integração com API de banco

O md original previa puxar o extrato direto do banco com senha, conta e agência do
usuário. Isso foi cortado por dois motivos:

1. **Não existe esse acesso.** O caminho legal é Open Finance Brasil, que exige
   instituição regulada pelo BCB, certificado ICP-Brasil, mTLS e perfil FAPI. A
   alternativa comercial é agregador (Pluggy, Belvo), com CNPJ e contrato.
2. **O requisito era logicamente impossível.** "Esconder a senha do banco, cifrando
   ou em arquivo temporário" não fecha: se o sistema precisa da senha para logar, ele
   precisa dela em claro no momento da chamada. Logo é reversível. Guardar credencial
   bancária de terceiro de forma recuperável não é criptografia mal feita — é o modelo
   estar errado.

Upload resolve o mesmo problema de negócio com zero credencial e zero regulação.

### Onde foi parar a ideia de "plugin por banco"

Virou **registry de parsers** (Etapa 3): OFX 1.x (SGML), OFX 2.x (XML), CSV com
mapeamento de coluna por banco, XLSX. Mesma arquitetura plugável, aplicada onde a
variação por banco realmente existe — o layout do arquivo exportado.

---

## Riscos conhecidos de upload (tratados — ver Segurança do upload)

| Risco | Mitigação |
|---|---|
| **XXE** — OFX 2.x é XML; entidade externa lê arquivo local e permite SSRF | DTD e entidade externa desabilitadas explicitamente no parser |
| **Formula injection no XLSX** — descrição começando com `= + - @` executa no Excel de quem abrir | Escape no export |
| Zip bomb / arquivo gigante | `UPLOAD_MAX_BYTES`, `UPLOAD_MAX_LINHAS`, timeout |
| Tipo forjado por extensão | Validação por magic bytes |
| IDOR | Toda query de domínio filtrada por `userId` |

---

## Etapas

| # | Escopo | Status |
|---|---|---|
| 1 | Scaffold, Docker, schema, migrations, config, backup, hardening | **feito** |
| 2 | Auth: registro, verificação de e-mail, login, TOTP, sessão, rate limit, auditoria | **feito** |
| 3 | Parsers + upload seguro | **feito** |
| 4 | Motor de matching (exato, tolerância, fuzzy, parcelado) | **feito** |
| 5 | Export XLSX + histórico e comparação | **feito** |
| 6 | Auditoria QA (2 ciclos) | **feito** |

---

## Dívida conhecida

- **`npm audit` reporta 1 moderate em `uuid`**, dependência transitiva do `exceljs`. É falta
  de checagem de limites em `uuid` v3/v5/v6 **quando um buffer é passado** — o exceljs usa v4
  sem buffer, então não há caminho de entrada. O fix disponível é downgrade major do exceljs.
  Aceito e monitorado.
- **Processamento é síncrono no request.** Com os tetos atuais (50 mil linhas) e o índice do
  motor isso resolve em milissegundos, mas volume muito acima disso pediria fila de trabalho.
- **PDF lista no máximo 60 linhas por seção** (o restante fica no XLSX). PDF de centenas de
  páginas gerado em memória por request seria negação de serviço barata.
- **Sem entrega real de e-mail.** Os drivers são `log` (console) e `arquivo` (`.eml`
  em `MAIL_DIR`). `NODE_ENV=production` é **recusado no boot** justamente por isso —
  conta que nunca recebe o link de verificação é conta inutilizável, e falha silenciosa
  é pior que boot negado. Falta um driver SMTP.
- **Anti-replay de TOTP tem uma fresta teórica**: duas requisições com o mesmo código,
  no mesmo instante, por sessões parciais distintas, podem passar as duas (check-then-act
  sem lock). O rate limit da rota é o que estreita a janela. Fechar de vez exige
  `UNIQUE (userId, passo)` numa tabela própria de passos consumidos.
- **Login por CPF não existe** — o md original previa; o modelo não coleta CPF (LGPD,
  necessidade). O login aceita e-mail **ou** nome de usuário.
- **Nome de usuário já em uso responde 202 sem enviar e-mail.** É o preço de não
  enumerar conta pela rota de registro; o front precisa orientar o usuário.
- **Front sem QR Code.** A tela de 2FA mostra a chave em base32 para digitação manual no
  app autenticador. QR exigiria gerar a imagem no servidor (dependência nova) — a CSP
  bloqueia gerador via CDN, e isso é proposital.
- Uma pasta de migration vazia (`..._auth_login_usuario`, a primeira das duas) ficou no
  histórico por causa de uma tentativa interrompida. Removê-la agora causaria drift no
  `_prisma_migrations`; sai junto do próximo `migrate reset` de desenvolvimento.
- `npm audit` reporta 3 HIGH em `deepmerge-ts`, dependência transitiva de
  `@prisma/config` → `prisma` (**CLI, dev-only**). É stack exhaustion ao mesclar
  objeto recursivo em arquivo de config controlado por nós; não há entrada de
  atacante no caminho. O fix disponível é downgrade para Prisma 6. Aceito e
  monitorado — revisar quando o Prisma 7.x atualizar a dependência.
