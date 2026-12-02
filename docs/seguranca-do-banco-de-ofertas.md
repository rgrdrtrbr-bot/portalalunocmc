# Segurança do banco de ofertas do Portal Aluno CMC

## Ação obrigatória antes da publicação

O token REST do Upstash que estava no JavaScript público deve ser tratado como
comprometido. Revogue-o no Upstash e gere um novo antes de publicar esta versão.
Remover o token do HTML não invalida cópias já carregadas, o histórico público do
Git ou versões anteriores do site.

Configure no projeto Vercel, como variáveis privadas do servidor, sem colocá-las
no HTML ou em arquivos versionados:

- `UPSTASH_REDIS_REST_URL` e `UPSTASH_REDIS_REST_TOKEN` (o token recém-gerado); ou
  `KV_REST_API_URL` e `KV_REST_API_TOKEN`, nomes que a integração de Marketplace
  da Vercel pode fornecer. O token somente leitura não serve para gravações.
- `BOOK_OFFERS_ADMIN_PASSWORD` (senha forte, com pelo menos 16 caracteres)
- `BOOK_OFFERS_ADMIN_USERNAME` (identificador do usuário master; padrão `master`)
- `BOOK_OFFERS_SESSION_SECRET` (segredo aleatório com pelo menos 32 caracteres)
- `BOOK_OFFERS_USER_ACCOUNTS_ENABLED` (começa como `false`; habilitar só depois
  da revisão do fluxo de contas)

Selecione os ambientes necessários no Vercel e gere uma nova implantação após
configurá-los. Não reutilize o token antigo.

## Comportamento da API

- `GET /api/portal-data?type=offers` e `?type=mural` retornam os dados públicos.
- Pais podem criar anúncios. A publicação de avisos no mural exige sessão
  administrativa. Os dados são validados e há limitação de frequência por
  endereço de origem.
- Modificar e excluir anúncios requer sessão administrativa. A senha é validada
  no servidor; a sessão é um cookie `HttpOnly`, `Secure` e `SameSite=Strict`.
- O usuário master autentica com nome de usuário e senha definidos no servidor;
  contas básicas nunca recebem nem podem solicitar privilégios administrativos.
- O master pode consultar, criar, editar, desativar, reativar e excluir contas
  básicas. A exclusão permanente da conta remove também os anúncios associados
  em uma operação atômica. As rotas não retornam hashes nem sais de senha.
- Operações de alteração nos arrays JSON são executadas com scripts Lua no Redis,
  evitando a sequência de leitura e gravação concorrente que podia perder ofertas.
- O formato e as chaves existentes dos anúncios e do mural são preservados.
- O balcão de fardamentos reutiliza a chave atual `cmc_portal_2027_book_offers`, diferenciando os registros pelo campo `category: "uniform"`; registros antigos sem categoria continuam tratados como livros. Não há migração nem criação de novas chaves Redis.
- Anúncios de fardamentos aceitam os tipos `Venda`, `Compra` e `Doação`; tipo de peça, tamanhos, modelo para itens diversos e descrição são validados no servidor. Mantêm a mesma proteção de sessão e propriedade dos demais anúncios. Os dados de contato exibidos publicamente seguem o consentimento exigido no fluxo de contas.
- Pré-visualizações Vercel são somente leitura por padrão. Escritas fora de
  produção exigem `BOOK_OFFERS_NONPRODUCTION_WRITES=true` e devem usar banco de
  teste isolado.
- Quando contas são habilitadas, novos cadastros usam uma chave Redis separada
  (`cmc_portal_2027_users`), senha derivada com scrypt e cookie `HttpOnly`,
  `Secure` e `SameSite=Strict`. O cadastro não pede endereço nem e-mail.
- Novos anúncios recebem o ID do autor no servidor. O usuário só pode marcar
  como vendido ou ocultar os próprios anúncios; as operações são atômicas no
  Redis. Ocultar usa exclusão lógica, preservando o registro para recuperação.
- Anúncios anteriores não têm autor associado e continuam sob administração;
  não são atribuídos a usuários por tentativa ou por nome/telefone.
- A lista pública atualiza as ofertas a cada 15 segundos enquanto a página está
  visível. Uma atualização realmente instantânea exigiria um canal push em
  tempo real; esse MVP evita adicionar infraestrutura ou custo.
- O master continua entrando pelo painel administrativo existente. O primeiro
  usuário com conta básica não recebe privilégios administrativos.
- A interface só confirma uma publicação depois que o servidor confirma a gravação.

O endpoint não fornece uma interface de administração de avisos do mural; essa
rotina preserva a possibilidade atual de publicar avisos e não expõe comandos
Redis ao navegador.

## Reforços adicionais

- `vercel.json` aplica cabeçalhos contra MIME sniffing e clickjacking, limita
  referências enviadas a outros sites e desativa permissões de câmera, microfone
  e geolocalização, que este portal não utiliza.
- O aviso visual de operação usa `textContent` para exibir mensagens, evitando
  interpretá-las como HTML.
- A troca do token comprometido e a configuração das quatro variáveis privadas
  são ações operacionais no Upstash/Vercel. Este repositório não contém nem
  deve receber esses segredos.
- O firewall da Vercel oferece mitigação automática de DDoS. A proteção
  personalizada por limite de requisições tem franquia incluída, mas pode gerar
  cobrança após o volume incluído no plano; confira o painel de uso antes de
  ativar regras WAF adicionais.
- Estas alterações de código e cabeçalhos não alteram nem migram as chaves ou
  os registros já armazenados no Redis.
