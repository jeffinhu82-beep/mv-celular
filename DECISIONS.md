# Decisões

Escolhas feitas onde a `SPEC.md` é omissa ou ambígua. Regra geral: a opção mais simples que cumpre a regra de negócio.

## Decisões em aberto da spec (padrões adotados)

| Tema | Padrão |
| --- | --- |
| Nome da loja | `[Nome da Loja]`, editável em Configurações → Loja |
| Taxas | Todas 0% e absorvidas pela loja até alguém configurar |
| Caixas | Um único caixa físico (uma sessão aberta por vez) |
| Peças da OS | Reservadas ao entrar na OS, saem do estoque na entrega |
| Taxa de diagnóstico | Opcional por OS |
| Garantia | 90 dias, configurável |
| Comissão | Não há |
| Implantação | VPS com Docker Compose e Cloudflare Tunnel, sem painel (`docker-compose.prod.yml`, `scripts/prod-*.sh`, passo a passo em `DEPLOY.md`) |
| Nota fiscal | A loja precisa emitir nota (decidido em 11/12/2026). NFC-e (65) e NF-e (55) pelo motor fiscal, prontas no código e desligadas por padrão: sem `FISCAL_MOTOR_URL` a loja funciona como antes. Ligar exige homologação antes de produção. O caminho do PAF (próprio credenciado ou de terceiro integrado) continua em aberto e decide se o Menu Fiscal e o DAV valem perante a SEF/SC. Até ligar, o comprovante é "não fiscal" |

## Dinheiro, taxas e resumo

- Cada pagamento grava valor cobrado, valor que quita a venda, acréscimo de repasse, troco e taxa. O resumo nunca recalcula com a taxa atual.
- Repasse ao cliente: `cobrado = round((desejado + fixo) / (1 − pct))`. O fixo entra no cálculo para a loja receber o valor cheio.
- Pagamento em dinheiro não tem taxa. Entrada avulsa também não.
- CMV é contado quando a venda é concluída e subtraído de volta no cancelamento.
- "Vendas" no resumo conta vendas concluídas e não canceladas.
- Esperado por forma de pagamento ignora custos pagos fora da gaveta.
- Cancelamento cai na sessão de caixa aberta quando a sessão original já foi fechada.
- Estoque insuficiente bloqueia a venda (não há venda com estoque negativo).

## Ordem de serviço

- Orçamento de OS usa o número da OS. Orçamento de venda é a própria venda com número `ORC-`.
- Sinal é um pagamento ligado à OS e religado à venda no faturamento.
- Estoque disponível = estoque − peças reservadas em OS abertas.
- OS reprovada com taxa de diagnóstico vai para a coluna de pronto e fatura só a taxa. Sem taxa, vai para cancelado.
- O quadro precisa de pelo menos uma coluna ativa de cada etapa: entrada, pronto, finalizado e cancelado. Coluna de entrada, andamento ou pronto só é arquivada vazia.
- Coluna com WhatsApp ligado exige texto da mensagem. Gatilho "ao mover" pergunta antes de abrir o `wa.me`; "manual" só pelo botão do card.
- "Atrasada" = previsão vencida enquanto a OS está em entrada ou andamento. Pronta, entregue ou cancelada não conta, porque o conserto já terminou.
- Mover card usa `afterId`: `null` põe no topo da coluna, ausente põe no fim, um id põe logo abaixo daquele card.
- Atualização parcial de OS mantém os campos omitidos.
- Checklist de entrada: `true` = OK, `false` = defeito, ausente = não testado. Observações ficam na chave `observacoes`.
- Senha de padrão gravada como a sequência de pontos `1-4-7-8` (grade 3×3, numerada da esquerda para a direita, de cima para baixo).
- Previsão de entrega é digitada como data e hora de São Paulo e gravada em UTC.
- Ao abrir uma OS, o comprovante de entrada abre na hora; a ficha da OS abre quando ele fecha.
- A ficha tem "Mover para…", que segue o mesmo fluxo do arrastar (aviso de WhatsApp, entrega, confirmação de cancelamento).
- Sinal usa o mesmo diálogo de pagamento em modo parcial. O botão some quando a OS fica pronta: aí o caminho é "Receber e entregar".
- Soltar card em "finalizado" abre o fluxo de entrega quando permitido; se não, o card volta e aparece um aviso. Soltar em "cancelado" pede confirmação.
- O aviso de WhatsApp "ao mover" mostra a mensagem antes de abrir o `wa.me`, e a abertura fica na linha do tempo.
- Filtros do quadro ficam na URL. Os próprios do quadro têm nome em pt-BR (`tecnico`, `atrasadas`, `paradas`, `todas`, `ver=lista`); busca e período reaproveitam `q`, `period`, `from` e `to` das outras telas.

## Acesso e dados

- O backend remove campos de custo (sem `product.cost.view`) e financeiros (sem `finance.view`) de qualquer resposta, num hook global.
- Quem não vê finanças recebe a configuração de taxas zerada (o PDV ainda calcula repasse no servidor).
- Quem edita produto sem ver custo mantém o custo gravado (o campo não é obrigatório no PUT).
- Sem perfil Gerente (pedido do cliente, 26/11/2026; a matriz da spec tinha quatro perfis). O dono da loja é o Administrador e cria em Equipe os perfis e usuários que quiser, escolhendo as permissões de cada um. Perfis padrão: Administrador, Caixa/Atendente e Técnico.
- A aprovação inline (desconto acima do limite, saldo a receber, cancelamento, reabrir caixa) aceita qualquer usuário cujo perfil tenha a permissão pedida. Os textos falam em "autorização", não em "gerente".
- O Administrador tem todas as permissões e elas não podem ser alteradas. Ninguém pode desativar a si mesmo.
- Perfis personalizados só podem ser excluídos sem usuários. Perfis do sistema não são excluídos.
- Clientes são anonimizados, nunca apagados. Usuários e produtos são desativados.
- Limite de desconto é editável em Equipe → Perfis e em Configurações → Padrões. O log só registra os perfis que mudaram.
- Upload de imagem aceita PNG, JPG e WEBP até 2 MB. SVG fica de fora (pode carregar script).
- Os testes injetam pontos de falha (`deps.failpoints`, só em memória) para provar o rollback das transações.

## Autenticação

- Bloqueio de 15 minutos depois de 5 senhas erradas seguidas, registrado no log.
- Limite de 20 tentativas de login por minuto por IP.
- Atrás da Cloudflare, o IP do cliente vem do cabeçalho de `CLIENT_IP_HEADER` (`cf-connecting-ip`), usado no limite de login, na sessão e na auditoria. Com o cabeçalho presente, o `X-Forwarded-For` não conta, porque qualquer um forja. O cabeçalho só é confiável porque a origem não tem porta aberta: o tráfego entra pelo túnel. Sem a variável (dev e Docker local) ou sem o cabeçalho na requisição, vale o `req.ip` do Fastify.
- Sessão de 12 horas, renovada a cada uso, em cookie `httpOnly` (`sid`).
- Usuário novo recebe senha temporária gerada na tela (mostrada uma vez) e troca no primeiro acesso.
- Senhas com argon2id.
- Entrada por e-mail e senha. O campo aceita também o usuário (identificador curto, fixo depois de criado): se o texto tem `@`, procura por e-mail; senão, por usuário. Os dois em minúsculas e sem espaços nas pontas. O mesmo vale na autorização inline ("E-mail ou usuário de quem autoriza"), que é onde o usuário curto mais ajuda no balcão.
- E-mail é obrigatório ao criar usuário e pode ser trocado na edição; é único. A coluna no banco é anulável só para os usuários que já existiam antes dele (a obrigatoriedade fica no schema: editar um usuário sem e-mail pede o e-mail). E-mail ou usuário repetido volta como erro do campo, não como 409 genérico.
- Mensagem de erro segue o que foi digitado ("E-mail ou senha incorretos." / "Usuário ou senha incorretos.") e não diz se a conta existe.
- Sem recuperação de senha por e-mail: o sistema não envia e-mail (a spec não pede). Quem esquece pede ao dono, que gera senha temporária em Equipe.

## Cadastros e estoque

- Estoque inicial do cadastro vira movimentação de ajuste. O estoque do seed entra como compra.
- Entrada de mercadoria recalcula custo médio ponderado.
- Estoque baixo é `estoque < mínimo`.
- Produto com preço 0 é peça "só OS" e não aparece no PDV.
- Importação de CSV é tudo ou nada: uma linha inválida cancela o arquivo e a tela mostra os erros por linha.
- A coluna `categoria` da importação recebe o nome, não o id. A comparação com as categorias existentes ignora maiúsculas, acentos e espaços repetidos (`categoryKey`). Nome que não existe vira categoria nova na mesma transação, com a grafia da primeira linha que o usar. A tela lista antes as categorias que vão ser criadas, para pegar erro de digitação. Se a importação falhar, nenhuma categoria fica.
- Telefone repetido avisa, mas não bloqueia.
- Busca global: clientes por nome/telefone/CPF, OS e vendas pelo número; cada resultado respeita as permissões.
- Campos fiscais do produto (11/12/2026), todos opcionais enquanto a forma de emitir nota não está decidida: GTIN, NCM, CEST, origem da mercadoria e CSOSN. Gravam só os dígitos (`3926.90.90` vira `39269090`). O formulário mostra os campos só para produto; serviço fica com tudo vazio. O GTIN tem coluna própria, separada do código de barras, porque o código de barras pode ser um código interno e a nota recusa GTIN com dígito verificador errado; GTIN vazio sai na nota como "SEM GTIN". O CSOSN vale para empresa do Simples Nacional: se o contador disser que a loja é do regime normal, troca por CST. A importação de CSV aceita as colunas `gtin`, `ncm`, `cest`, `origem` e `csosn`, e a mudança desses campos entra no log do produto.

## Interface

- Campo de dinheiro estilo caixa eletrônico (digita da direita para a esquerda).
- Diálogos viram folha inferior no celular.
- Em dev o Vite faz proxy da API (sem CORS). Em Docker o nginx faz o mesmo.
- Todos os itens do menu da spec estão entregues; cada um aparece só para quem tem a permissão do módulo.
- Auditoria é item próprio do menu (permissão `audit.view`). "A receber" fica dentro de Histórico.
- Ordem das colunas do quadro é salva de forma otimista e volta se a API recusar.
- Configurar taxas substitui todas as regras pelas linhas exibidas. Reduzir o máximo de parcelas descarta as faixas acima.
- PWA com ícone maskable próprio (512 px) e `apple-touch-icon` em PNG. É instalável e guarda a casca do app em cache (abre sem rede até a tela de login), mas precisa da API para funcionar: nada de fila offline. Atualiza sozinho (`autoUpdate`); o nginx manda `no-cache` em `sw.js` e `index.html`, e o service worker não intercepta `/api` nem `/uploads`.

## Paleta (substitui a tabela de Identidade visual da spec)

Tema claro com o vermelho da loja (16/12/2026: o escuro ficava ruim de enxergar; pedido para clarear sem perder a identidade). O tema escuro anterior saiu inteiro; não há alternância. A base é o tema claro do boilerplate, com o vermelho no lugar do azul. A spec não foi alterada; os valores valem a partir daqui. Para outra marca, troque os tokens `--primary*` e `--chart-1` de `apps/web/src/styles.css`, a coluna Em conserto (`apps/api/src/seed/base.ts`) e os presets do quadro (`apps/web/src/pages/settings/kanban-tab.tsx`).

| Token | Valor | Uso |
| --- | --- | --- |
| `background` | `#f5f3f2` | Fundo da página: cinza claro levemente quente, que acompanha o vermelho |
| `surface` | `#ffffff` | Cards, diálogos, barra lateral, cabeçalho |
| `surface-2` | `#faf8f7` | Campos e linhas alternadas |
| `surface-hover` | `#f2eeed` | Hover de linhas e itens |
| `surface-3` | `#ebe6e4` | Chips e controles sobre `surface-2` |
| `border` | `#e5e0de` | Divisórias |
| `border-strong` | `#c9c1be` | Hover de bordas e barra de rolagem |
| `border-input` | `#8f8581` | Borda de campo, checkbox e switch (≥ 3,4:1 sobre branco e `surface-2`) |
| `primary` | `#d51d33` | Marca, o vermelho do sistema antigo da loja: preenchimento, borda de foco, item ativo, série principal de gráfico (5,2:1 sobre branco) |
| `primary-solid` / `-hover` | `#d51d33` / `#b51022` | Fundo de botão com texto branco (5,2:1 e 7,5:1); o hover é o do sistema antigo |
| `primary-text` | `#b3142a` | Texto vermelho pequeno: links, item ativo (≥ 5,5:1 em todas as superfícies, inclusive `primary/10`) |
| `danger` | `#cc2f2f` | Alerta: borda e fundo de atrasado, vencido, recusado, ação destrutiva |
| `danger-solid` / `-hover` | `#c42b2b` / `#a82323` | Botão destrutivo com texto branco |
| `danger-text` | `#b42323` | Texto de alerta, erro e valor negativo (≥ 5,2:1) |
| `text` | `#1f1918` | Quase preto, quente |
| `text-muted` | `#615855` | ≥ 5,5:1 em todas as superfícies |
| `success` | `#106a40` | Texto e preenchimento (≥ 5,3:1) |
| `warning` | `#874d00` | Âmbar escuro para servir de texto (≥ 5,4:1) |
| `info` | `#5847c2` | Índigo (≥ 5,4:1) |
| `chart-1` a `chart-5` | `#d51d33`, `#0e8f79`, `#b97c0c`, `#7b6bd6`, `#a39a97` | Séries de gráfico; `chart-1` é o vermelho da marca (vendas); `chart-5` é cinza e serve só para o que ainda falta numa pilha |

- Marca e alerta são da mesma família, então o vermelho aparece pouco: botão principal, item ativo do menu, foco, barras de vendas, marca da loja e a faixa do login. O resto é branco e cinza. Alerta usa os tokens `danger` (`text-danger-text`, `Badge tone="danger"`, `variant="danger"`, asterisco de obrigatório, erro de campo, login, autorização e toast). Âmbar (`warning`) fica para aviso que não impede nada.
- Elevação: o que está no plano da página é card branco com borda de 1 px sobre o fundo cinza; sombra só no que flutua (`shadow-raised`, `shadow-popover`, `shadow-dialog`), tingida do tom do texto. Fundo atrás de diálogo é `bg-scrim`, não preto.
- Raios: controles 8 px, cards 10 px (`rounded-card`), diálogos 12 px, painel inferior no celular 16 px. Diálogo no celular abre como painel inferior; de `sm` para cima é janela centralizada.
- Login e troca de senha usam `AuthFrame` (`components/layout/auth-frame.tsx`): faixa vermelha com a marca da loja, cumprimento pela hora e o nome da loja, cartão branco por cima. O cumprimento é branco sólido: com `white/90` ficava em 4,43:1 sobre o vermelho.
- Barra lateral e cabeçalho brancos; item ativo com fundo vermelho claro, texto vermelho e barra de 3 px à esquerda. Marca da loja (`StoreMark`) é a mesma no menu e no login.
- Estado encerrado (card finalizado ou cancelado no quadro, pagamento estornado, venda cancelada, usuário inativo) usa `text-muted`, nunca opacidade, que derrubava o contraste abaixo de 4,5:1.
- Cores das colunas do quadro no claro (seed e presets; todas ≥ 3:1 sobre branco, porque aparecem como bolinha ou faixa ao lado do nome): Recebido `#5B7896`, Em análise `#7B6BD6`, Orçamento enviado `#B97C0C`, Aguardando aprovação `#D0632A`, Em conserto `#C42B2B`, Aguardando peça `#C0508A`, Pronto `#178A52`, Entregue `#106A40`, Cancelado `#8C8381`. A migration `light_kanban_colors` troca só as colunas que ainda tinham a cor exata do tema escuro; cor escolhida pelo dono fica.
- Balão de prévia do WhatsApp em Configurações usa as cores do WhatsApp claro (`#d9fdd3` e `#111b21`).
- Ícones do PWA continuam os mesmos (fundo escuro com o desenho vermelho); `theme-color` é `#ffffff`, como o cabeçalho, e o fundo do manifesto é `#f5f3f2`.
- Contraste conferido por script nas rotas principais em 1366 px e 390 px, mais login, ficha da OS, detalhe da venda e diálogo de pagamento: nenhum texto abaixo de 4,5:1 (3:1 para texto grande).
- Sem logo cadastrado, a marca mostra a inicial do nome da loja (`storeInitial`), ignorando colchetes e símbolos.
- Cor padrão de coluna no banco continua `#8C8381` (migration `kanban_color_default`); na prática a API sempre recebe a cor.
- Caixas com `overflow-x-auto` levam `relative`: rótulos `sr-only` e inputs nativos absolutos escapavam da rolagem e faziam a página inteira rolar para o lado no celular.
- Card "Formas de pagamento" da Início tem 3 colunas (Forma, Bruto, Líquido); a taxa aparece em linha menor sob o líquido. Com 4 colunas o líquido era cortado na grade de 3 colunas.
- Na linha do tempo da venda, `sale.completed` aparece como "Venda registrada com saldo a receber" quando a venda nasceu com saldo (status `pending` no registro, venda ainda pendente ou com recebimento de saldo posterior).

## Caixa, PDV e histórico

- Formulários do caixa usam estado controlado. O valor de abertura sugere o último contado.
- O Caixa/Atendente tem os botões Sangria e Custo; o gerente aprova na hora, no mesmo diálogo.
- Reabrir aparece para quem tem `cash.reopen` ou `cash.open_close`.
- Preço no PDV é editável por todos; mudar o preço pede aprovação (`sale.price_override`).
- Taxas ficam mascaradas para quem não vê finanças.
- Orçamento pode ser salvo com o caixa fechado. Orçamento vencido não é convertido: a API devolve 409, a lista mostra "Vencido" e o PDV bloqueia com aviso.
- Cancelar orçamento usa `sale.cancel`. A lista de orçamentos mostra todas as situações.
- Quantidade no carrinho limitada ao estoque disponível já na tela.
- Leitor de código de barras: busca exata ao apertar Enter.
- Atalhos: F4 limpa o cliente; Esc descarta a venda só quando não há diálogo aberto.
- "Deixar pendente" fica no modal de pagamento. Ao converter um orçamento, "Salvar como orçamento" some.
- Modal de pagamento (venda, entrega de OS, sinal e saldo): sem forma escolhida, mostra "Como o cliente vai pagar?" com as quatro formas. Depois de escolher, cada forma vira uma linha (sem numeração) e os botões "Pagar o restante com" só aparecem enquanto falta valor; o novo pagamento já entra com o que falta. O total aparece uma vez, grande, no resumo, com o estado: "Falta pagar" (aviso), "Troco" (grande) ou "Pagamento completo". Taxas e líquido ficam no rodapé do resumo, só para quem vê finanças. A simulação de 1x a 12x é um botão neutro, para não parecer erro. No celular o resumo vem antes das linhas.
- Cancelar venda pode ser aprovado por gerente na hora.
- Detalhe da venda é página própria (`/vendas/:id`). O card de resultado some em venda cancelada.
- "Margem após taxas" = total − custo − taxas + acréscimo de repasse.
- `reversedFeeCents` também é removido para quem não vê finanças.
- Histórico abre no mês corrente; filtros ficam na URL. Orçamentos cancelados não aparecem no histórico de vendas.
- Totais do histórico ignoram vendas canceladas e respeitam os filtros.
- Mensagens de WhatsApp usam os modelos padrão de `@loja/shared` no front.
- Impressão usa um portal próprio com `@page` dinâmico (cupom 80 mm ou A4).
- O E2E usa banco (`loja_e2e`) e portas próprias (API 3391, web 5191) para não tocar no banco de dev.

## Início

- Quem tem `finance.view` vê o resumo completo; o período padrão é hoje e fica na URL.
- Layout enxuto (pedido do dono depois da primeira versão): uma faixa de resumo no topo com o Resultado estimado em destaque e, ao lado, Vendas (total, quantidade e ticket médio), Recebido, Dinheiro na gaveta e A receber, sem caixas separadas. Depois vêm o gráfico e as formas de pagamento, os cards de OS, A receber e Estoque baixo, e as últimas vendas.
- Desvio da tela da spec ("cards dos indicadores"): os indicadores da composição do Resultado (recebido, entradas avulsas, taxas, custo dos produtos, custos registrados e "Nenhum custo registrado" quando não há) ficam atrás de "Ver composição", não em cards; "Dinheiro esperado na gaveta" virou "Dinheiro na gaveta" com a legenda "Esperado agora"; aberto ou fechado fica salvo no navegador. Linhas zeradas somem; "Fora do resultado" (suprimentos e saídas de caixa, que movem dinheiro e não geram lucro) só aparece se tiver valor.
- Formas de pagamento listam só as formas usadas no período (sem nenhuma, "Nenhum pagamento no período"), com bruto, líquido e a taxa embaixo do líquido; o total só aparece com duas formas ou mais.
- OS: contadores de atrasadas e paradas sempre visíveis; etapas sem OS somem.
- As três listas curtas (A receber, Estoque baixo, Últimas vendas) mostram 5 itens; o link "Ver todos" fica no cabeçalho do card. O tipo (venda ou OS) sai do prefixo do número, sem selo. Últimas vendas mostram a situação só quando não é "Concluída"; no celular o cliente vai embaixo do número e somem as colunas Quando e Vendedor.
- O gráfico mostra o total das vendas concluídas: por hora em "hoje/ontem" (8h às 18h, estendido se houver venda fora disso) e por dia nos demais períodos. Sem vendas, o eixo de valores some e fica só o aviso.
- Links da Início respeitam permissão: quem não abre o módulo vê o item como texto.
- O card "A receber" leva à aba `/vendas?aba=receber`; "Estoque baixo" leva a `/produtos?estoque=baixo`, que já abre filtrado.
- Na aba A receber (`/vendas?aba=receber`), a coluna Descrição mostra o número da OS + aparelho (venda de OS) ou o primeiro item + "N itens". No card da Início, só a OS pronta mostra o aparelho; venda mostra cliente e idade.
- Resumo reduzido: vendas do dia só para quem tem `sale.create` (quantidade e total no cabeçalho do card, sem caixas à parte); OS só para quem tem alguma permissão de OS (OS atrasada mostra o selo e o prazo sem destaque).
- A tela se atualiza sozinha a cada 60 s.

## Relatórios, auditoria e desempenho

- Relatórios (`report.view`) em quatro abas na URL (`?aba=itens`, `?aba=os`, `?aba=financeiro`); período padrão é o mês corrente, com o mesmo seletor da Início.
- "Recebido" e "Recebido por forma" vêm do caixa (como na Início), então incluem pagamentos de OS e sinais; "Vendas" conta só vendas concluídas pela data de conclusão.
- OS concluída = primeira entrada numa coluna de etapa Pronto ou Entregue dentro do período; tempo médio vai da abertura até essa entrada. Abertas = criadas no período.
- Custos e taxas da aba Financeiro só para `finance.view`; sem ela a aba mostra só os fechamentos de caixa. Clicar num fechamento abre o relatório do caixa só para quem tem alguma permissão de caixa ou `finance.view`.
- CSV: cada tabela exporta a si mesma no navegador (sem rota de CSV na API). Separador `;`, BOM UTF-8, vírgula decimal sem milhar, valores em reais com "(R$)" no cabeçalho, horas em decimal. Nome do arquivo com o período: `vendas-por-dia_2026-11-01_a_2026-11-30.csv`.
- Histórico → Vendas exporta em CSV todas as vendas do filtro atual, não só a página: o botão busca `/api/sales/export`, que usa o mesmo filtro e o mesmo escopo da lista (quem não tem `sale.view_all` exporta só as próprias vendas). Uma linha por venda, com formas de pagamento, itens (`2x Produto`), desconto, total e saldo a receber. Sem custo. Com Situação em "todas", as canceladas vêm junto (coluna Situação), como na lista; para somar o vendido, filtre Concluída ou some sem as canceladas.
- Itens vendidos (`?aba=itens`, `/api/reports/sale-items`): uma linha por item das vendas que a aba Vendas conta (concluídas e pendentes pela data de conclusão), sem as canceladas. O total do item já desconta o desconto do item, mas não rateia o desconto dado no total da venda (igual a Mais vendidos), por isso a soma pode passar um pouco do total vendido. Busca e paginação no navegador (50 por página), sem limite de linhas; clicar abre a venda só para quem tem `sale.view_all`. Sem colunas de custo.
- Desempenho fica em Equipe → Desempenho (`team.manage`, rota `/api/team/performance`), não em Relatórios: é dado de pessoa.
- Auditoria: período padrão é o mês; filtros por grupo de ação (prefixo, ex.: `auth.`) e por pessoa, incluindo usuários inativos marcados "(inativo)". 50 por página.
- Ações e campos aparecem com rótulos em pt-BR (`@loja/shared/audit`). O detalhe mostra só os campos que mudaram, com botão para ver os demais; mudança de perfil lista permissões adicionadas e removidas.

## Desempenho do front e celular

- Telas carregadas sob demanda (`React.lazy`), inclusive a Início, para o gráfico (recharts) não pesar no bundle inicial. Se um deploy novo invalidar um chunk já aberto, a tela de erro diz "O sistema foi atualizado" e só oferece recarregar.
- Tabelas no celular: colunas secundárias somem (`hidden sm:table-cell`) e a informação vai como linha embaixo na célula principal. Colunas só de desktop usam `xl:`, não `lg:`: com a barra lateral (lg+), a área útil a 1024 px é ~736 px.
- `DataTable` não força largura mínima: o texto quebra para caber. Ficam com rolagem horizontal de propósito só o quadro Kanban, as faixas de abas e, no desktop, a matriz de permissões (primeira coluna fixa) e as tabelas de taxas; no celular essas duas viram listas.
- Perfis e permissões: a matriz (perfis em colunas) só aparece a partir de 768 px. Abaixo disso, um seletor "Perfil para editar" mostra um perfil por vez, com cada permissão numa linha inteira tocável; o seletor marca "não salvo" nos perfis alterados, o perfil recém-criado já vem selecionado e a barra "Alterações não salvas" fica presa no rodapé com Descartar e Salvar. A troca é por `useMediaQuery`, não por CSS, para não duplicar os rótulos acessíveis.
- Taxas no celular (abaixo de 640 px): cada forma vira um bloco com o switch "Repassar ao cliente" na linha do nome e Percentual/Fixo lado a lado. O simulador fica com Forma, Cliente paga e Loja recebe; parcela e taxa vão como linha embaixo da forma.
- Abas: o foco por teclado/toque pinta o fundo da aba em vez do contorno, que a rolagem horizontal da faixa cortava em barras vermelhas.
- Histórico de vendas: o filtro e a coluna de pagamento se chamam "Forma".

## Seed

- Senha de todos os usuários: `loja12345`.
- E-mails dos usuários do seed no domínio reservado `.test` (`carlos@loja.test`, `ana@loja.test`, `diego@loja.test`, `rafael@loja.test`), que nunca entrega mensagem de verdade.
- O seed só roda em banco vazio. Para recriar: `pnpm db:reset`.
- Produção não usa o seed: a API roda `prisma/bootstrap.ts` a cada início. Com o banco sem usuários e `ADMIN_EMAIL` definido, cria perfis, colunas, modelos de mensagem, taxas zeradas, categorias de despesa e um único Administrador com `ADMIN_PASSWORD` como senha temporária (troca obrigatória no primeiro acesso). Não cria produto, cliente nem os usuários `.test`, e deixa CNPJ, endereço, WhatsApp e chave Pix em branco para o dono preencher. Tudo numa transação. Com usuários no banco, não faz nada.
- O seed de demonstração configura taxas típicas (Pix 0,99%, débito 1,99%, crédito 1x 3,49%, 2x 4,49%, 3x 4,99%, +0,5% por parcela acima de 3x). Instalação limpa (`SEED_DEMO=false`) começa com tudo em 0%.
- A venda pendente do seed é da Ana, aprovada pelo dono (admin).
- As OS de demonstração são criadas pela própria API (`app.inject`) com o relógio de cada dia, então passam pelas mesmas regras, auditoria e caixa que o uso real. Cobrem todas as colunas, sinal, entrega pendente, retorno em garantia e recusas com e sem taxa.
- Desconto de técnico acima do limite dele, no seed, usa aprovação inline do dono (admin), como na tela.

## Produção

- Docker Compose gerenciado pelo Dokploy desde 2026-12-04, como app Compose com o mesmo `docker-compose.prod.yml`. Em 2026-11-27 o Dokploy tinha sido descartado: o deploy automático pede o painel exposto, o painel tem histórico de falhas de segurança, ele ocupa memória e era uma camada a mais para uma loja só. A decisão mudou porque o VPS vai hospedar sistemas de outros clientes, e um painel único para todos compensa a camada a mais. As mitigações:
  - painel só por túnel SSH;
  - bloco `DOCKER-USER` em `/etc/ufw/after.rules`, que descarta o que chega pela interface pública com destino a containers, fechando as portas 80, 443 e 3000 que o Dokploy publica;
  - deploy só manual, sem webhook.
- O Dokploy roda o compose com outro nome de projeto (`mvcelular-loja-…`), então os volumes de produção são `mvcelular-loja-…_pgdata` e `mvcelular-loja-…_uploads`. Os scripts `prod-*.sh` continuam no repo para um servidor sem painel, mas não rodam no servidor atual: subiriam o projeto `loja` antigo com o mesmo token de túnel.
- Backup pelo Dokploy para um bucket privado do Backblaze B2, cifrado com rclone crypt. A chave fica no gerenciador de senhas. Os horários são de Brasília:

  | O quê | Horário | Guarda |
  | --- | --- | --- |
  | Banco | 03:00 | os 30 últimos |
  | Volume de fotos | 03:15 | os 14 últimos |
  | O próprio Dokploy (banco dele com as variáveis dos apps, mais `/etc/dokploy`) | 03:30 | os 14 últimos |

  No app Compose, o Restore do Dokploy roda `pg_restore --clean` no banco de produção. Por isso o teste de restauração é feito à parte, num Postgres descartável e sem rede (`~/dokploy/teste-restauracao.sh`, passo a passo em `DEPLOY.md`).
- Cada projeto do VPS tem o seu compose e o seu próprio `cloudflared` com o token do seu túnel. Não há rede nem proxy compartilhados, então o `api` de um projeto não colide com o de outro. A rota do túnel aponta para `http://web:80`.
- O `cloudflared` leva `TUNNEL_URL=http://web:80` no compose. Um túnel criado pela linha de comando (sem o painel Zero Trust, que pede cartão) não tem rotas remotas e usa essa origem. Num túnel criado pelo painel, a rota remota prevalece e a variável não muda nada.
- A loja não publica nenhuma porta: só `expose`. O firewall do provedor só deixa entrar pela 22. O Dokploy publica 80, 443 e 3000, e o bloco `DOCKER-USER` fecha essas portas para a internet.
- O compose de produção tem `name: loja` (volumes `loja_pgdata` e `loja_uploads`), separado do projeto de dev `loja-assistencia`. O `.env` do servidor traz `COMPOSE_FILE=docker-compose.prod.yml`, para `docker compose` funcionar na pasta sem `-f`.
- O nginx resolve `api` pelo DNS do Docker a cada 10 s (`resolver 127.0.0.11`), porque um redeploy só da API troca o IP do container e o nginx guardaria o antigo.
- Logs de container com rotação (10 MB × 3) no próprio compose, para não lotar o disco.
- `pgdata` monta em `/var/lib/postgresql` (layout do Postgres 18). Uploads ficam no volume `uploads`.
- Deploy (`scripts/prod-deploy.sh`): `git pull --ff-only`, backup `-pre-deploy` se o Postgres estiver de pé (sem `BACKUP_REMOTE`, só avisa, para o primeiro deploy poder ser repetido antes do bucket existir), `pull` das imagens prontas (Postgres e `cloudflared` pegam correções), `up --build --wait`, limpeza de imagens. O corpo fica numa função para o `git pull` poder alterar o próprio script.
- Backup (`scripts/prod-backup.sh`, cron diário às 03:00 de São Paulo): `pg_dump -Fc` conferido com `pg_restore --list` antes de subir; rclone para um bucket R2 ou B2 (`BACKUP_REMOTE`). Fotos vão com `rclone copy`, nunca apagadas do bucket. Dumps com mais de 30 dias saem só depois de um envio bem-sucedido. `BACKUP_PING_URL` (healthchecks.io) avisa quando o backup não roda.
- Restauração (`scripts/prod-restore.sh`): escolhe o dump antes de fazer o backup `-pre-restore` (senão `latest` seria ele mesmo), e `latest` ignora os `-pre-restore` (num servidor novo, o `-pre-restore` é o banco vazio e repetir a restauração o traria de volta), carrega em `<banco>_restore` com o sistema no ar, para a API só para trocar os nomes numa transação (`<banco>` vira `<banco>_previous`) e devolve as fotos sem apagar nenhuma. Falha antes da troca deixa o banco atual intacto.
- Servidor novo: sobe com `ADMIN_EMAIL` vazio (o bootstrap não cria ninguém) e restaura o último backup. Com e-mail e sem senha num banco vazio, o bootstrap recusa e a API não sobe.

## Emissão fiscal (NFC-e pelo motor)

- Trazida do trabalho fiscal do projeto irmão em 24/12/2026 e adaptada à loja única: sem camada de várias lojas, o contexto dos segredos usa o nome fixo `loja` e a chave é a `SECRET_ENCRYPTION_KEY` da instalação. Nada fiscal liga sozinho: sem `FISCAL_MOTOR_URL` o varredor não roda, a rota de aviso do motor responde 404, o botão do Menu Fiscal não aparece, orçamento e OS não geram DAV e a venda segue sem nota, como antes.
- O `docker-compose.prod.yml` só repassa `FISCAL_*` e `PAF_*` (vazios por padrão). Não há rede externa obrigatória: o motor é alcançado pela URL em `FISCAL_MOTOR_URL`, então o deploy não quebra num servidor sem motor.
- O ERP não assina nem fala com a SEFAZ. Monta a NFC-e da venda e entrega ao motor fiscal (`motor-fiscal/`), que guarda o A1 e o CSC. A loja é uma empresa no motor; a instalação é um integrador (`mfi_`, só no ambiente do servidor), que cria a empresa e define o webhook dentro do domínio que o admin do motor liberou.
- Chave da empresa (`mfk_`) e segredo do webhook ficam no banco da loja, selados com a `SECRET_ENCRYPTION_KEY` e com contexto (`fiscal:loja:<empresa>:<campo>`). Banco copiado de outra instalação não abre a chave: a emissão pausa sozinha em vez de emitir em nome de outra empresa.
- Certificado, senha e CSC só pela linha de comando do servidor (`scripts/fiscal.ts`), com a senha e o token por variável ou entrada padrão. A tela Fiscal não tem campo para eles.
- O vínculo não "adota" empresa existente pelo CNPJ: se o motor responde `empresa_ja_existe`, o operador resolve. Adotar pelo CNPJ deixaria um CNPJ digitado errado tomar a empresa de outro cliente do mesmo motor e emitir com o certificado dele.
- Troca de CNPJ ou de ambiente de loja vinculada só pela linha de comando do servidor (`fiscal environment`), com a emissão desligada e sem nota pendente. Produção exige `FISCAL_PRODUCTION_ALLOWED=true` na instalação.
- Intenção durável: a venda grava a `FiscalEmission` (pedido congelado; o `id` é o `idIntegracao`) na mesma transação. O envio é depois do commit; se falhar, o varredor (15 s, só com o motor configurado) repete com espera crescente. Com `sentAt` preenchido, sempre consulta o motor pelo `idIntegracao` antes de reenviar.
- O PDV manda um `requestId` por carrinho (novo só quando o carrinho é zerado). A API trava pelo `requestId` (`pg_advisory_xact_lock`) e devolve a venda existente: clique duplo e queda de conexão não duplicam venda, caixa, estoque nem nota. Se o carrinho mudou depois de uma resposta perdida, a venda que vale é a primeira.
- Falha fechada com a emissão ligada (422 `FISCAL_INVALID`, antes de gravar): item avulso ou serviço, produto sem NCM, CFOP, unidade, origem ou CSOSN, saldo a receber, acréscimo de cartão, total a partir de R$ 10.000,00 sem CPF e a partir de R$ 200.000,00. Cada um desses depende de decisão do dono ou do contador.
- Desconto do total rateado pelos itens pelo maior resto (`apportionCents`, só inteiros). `vPag` de cada forma é o que quitou mais o troco; `vTroco` é a soma dos trocos.
- Aviso do motor: assinatura Standard Webhooks sobre o corpo cru (janela de 5 min), descarte por `webhook-id` (`FiscalWebhookEvent`), CNPJ da chave igual ao da loja e releitura no motor com a chave da loja (404 é de outra empresa). Só aplica se o `atualizadaEm` do motor for mais novo; segue a substituta da contingência.
- Situação fiscal separada da comercial na venda (`fiscal.situation`). Comprovante da loja continua "não fiscal"; o DANFCE (80 mm) vem do motor e reimprimir só baixa de novo, sem emitir.
- CFOP e unidade são campos do produto, informados pelo contador. O sistema não sugere CFOP nem CSOSN.
- Modelo pela regra, não pelo operador (`fiscalModelFor`, Ato DIAT 54/2026, Anexo II, Req. IV, II): CNPJ, ou CPF com inscrição estadual (produtor), → NF-e 55; sem comprador, só CPF ou destinatário com CPF sem inscrição → NFC-e 65, com CPF e nome. CPF e destinatário juntos é 422. Destinatário de outra UF é recusado até o contador definir CFOP interestadual e DIFAL. A NF-e exige `nfeSeries` na configuração.
- Cancelar a venda com nota autorizada chama o motor antes da transação comercial. Recusa do motor (prazo, evento em andamento) é 409 `FISCAL_CANCEL_REFUSED` sem mexer em nada; motor inalcançável é 503 `FISCAL_UNAVAILABLE`. Seguir mesmo assim (`acceptFiscalDivergence`) exige `fiscal.manage` (aprovação inline) e deixa a venda `divergent` no resumo fiscal, com o resultado do último cancelamento na mensagem. Se o motor responde `nota_cancelada`, o ERP relê a nota e cancela normalmente.
- Venda com intenção ainda não enviada (pausa) é retirada (`withdrawn`) na mesma transação do cancelamento, por `updateMany` condicionado a estado, `sentAt` nulo e lease livre; intenção em voo é 409 `FISCAL_IN_FLIGHT`.
- Eventos ficam em `FiscalEvent` por documento (`motorEventId` único), inclusive a recusa do motor (`recusado`, sem id do motor), com quem pediu, texto e resultado. Webhook de evento relê o evento no motor antes de aplicar; a varredura relê eventos pendentes e, para a original de contingência já resolvida sem evento local, lista os eventos dela no motor.
- Nota nova para a mesma venda (`reissue`) só com a venda concluída e o documento atual rejeitado (fora de contingência), cancelado ou inutilizado; remonta o pedido da venda (itens, pagamentos não estornados, destinatário anterior) e é uma nova `FiscalEmission` com `attempt + 1`. Seguindo o motor, nota rejeitada fica com o número: inutilizar é uma ação à parte, não pré-requisito.
- NFC-e de contingência rejeitada não é inutilizada (o cupom já foi entregue): `correct` remonta o pedido da venda e o motor reassina com a mesma chave.
- Prazo da inutilização (dia 10 do mês seguinte) sai do ano e do mês da chave de acesso (`voidDeadline` em `@loja/shared`), não de uma data gravada: a chave é o que a SEFAZ usa, e assim não precisa de coluna nova nem depende do `createdAt` do banco. O dia é contado em America/Sao_Paulo. A lista de números a inutilizar fica em Configurações > Fiscal (`pendingVoids` em `GET /api/fiscal/settings`), só do ambiente atual da loja, para que sobras da homologação não fiquem avisando depois da troca para produção. Sem antecedência fixa: aviso amarelo no mês da emissão, vermelho a partir da virada do mês. A Início não mostra o aviso.
- Menu Fiscal (PAF-NFC-e) com acesso `auth`, sem permissão: o Req. VI exige acesso "irrestrito (sem exigência de senhas ou níveis de acesso)", e o § 1º admite a tela de login sem o botão, com o aviso "MENU FISCAL INACESSÍVEL NESTA TELA". O botão fica no cabeçalho (todas as telas), não só no PDV.
- Código do produto para o fisco é `Product.code` (inteiro sequencial, único, criado pelo banco), usado no `cProd` da nota e no P2/E2. O SKU continua livre para a loja. A migração numera os produtos existentes pela data de criação.
- Os campos do P2 que a loja não tinha (IPPT, CST e alíquota do ICMS, CST e `cClassTrib` do IBS/CBS, alíquotas estadual e municipal do IBS) ficam no produto, nulos até o contador informar. O Arquivo I é recusado com a lista do que falta; nada é preenchido com valor padrão. CEST é opcional. Serviços e produtos inativos não entram no P2; produtos que não controlam estoque não entram no E2.
- IAT do P2 é sempre `A` porque o arredondamento é meio para cima (`divRoundHalfUp`).
- Estoque do E2 na abertura do dia = instante da primeira nota emitida na data (ou da venda que a originou, se for do mesmo dia); sem nota no dia, o estoque atual. Calculado pelo saldo menos os movimentos desde esse instante, sem foto diária do estoque.
- Identificação do PAF e arquitetura vêm das variáveis da instalação (`PAF_*`), as mesmas do motor, e não da tela: são do programa, não da loja. A API não sobe com `PAF_*` pela metade, sem data da versão ou com `nuvem` sem provedor. O motor não expõe a identificação dele, então a igualdade entre os `PAF_*` do ERP (tela) e os do motor (U2, U3 e `verProc`) é regra de implantação, conferida no ensaio contra o motor real.
- DAV (Req. V) para o orçamento de balcão e a OS, só com o Menu Fiscal ligado (`PAF_*` preenchidos e loja vinculada ao motor). Tabelas próprias (`Dav`, `DavItem`, `DavChange`), separadas da venda: a conversão continua reaproveitando a linha do orçamento e trocando os `SaleItem`, mas o DAV guarda os itens dele e o log de alteração. Nenhuma `@Check` nem índice além de FK e unicidade (`number`, `saleId`, `serviceOrderId`).
- DAV passa a `E` ("emitido DF-e") quando a venda grava a intenção da nota (`recordEmissionIntent`), e não quando a SEFAZ autoriza: a partir daí a nota existe (inclusive em contingência), a venda não muda mais e o resto da vida da nota fica na `FiscalEmission`. Exceção conhecida: venda cancelada antes do envio (intenção retirada) deixa o DAV em `E` sem nota.
- `#DAV` vai no `infCpl` sem as aspas do texto da norma (`#DAV 0000000042`), porque o validador do motor recusa aspas no texto livre. Formato a conferir com a SEF/SC.
- No D4, subtotal = soma do valor bruto dos itens ativos do D5, desconto = só o do total (o desconto de item vai no D5), total = total da venda. Com desconto de item, subtotal menos desconto não fecha com o total; a leitura literal do leiaute foi mantida e a dúvida está anotada.
- O cliente do DAV (nome e CPF) é cópia: a anonimização do cliente não apaga o DAV, que é registro fiscal com guarda obrigatória.
- OS também gera DAV (o Req. V, caput, cita "ordens de serviço"), com título "ORDEM DE SERVIÇO" e a mesma numeração do balcão. O DAV nasce no primeiro orçamento com itens da OS e é revisado (log `A`, `I`, `E`) a cada novo orçamento; a entrega só liga a venda ao mesmo DAV (`Dav.saleId` passa a ser opcional e o DAV tem `serviceOrderId` único), então não há DAV duplicado na entrega. OS que já tinha itens antes do Menu Fiscal não ganha DAV: inventar o histórico seria pior que não ter.
- A OS técnica, o DAV e o financeiro ficam separados: a OS guarda o atendimento (aparelho, estágios, itens de trabalho), o DAV guarda o documento (itens congelados, log, situação) e o dinheiro continua em `Payment` e `CashMovement`. O DAV não tem campo de pago nem de saldo e nenhum pagamento aponta para ele. Separar não prova conformidade: as decisões que dependem do fisco ficam bloqueadas com explicação (abaixo).
- Recusar o orçamento da OS não baixa o DAV, porque a aprovação pode ser registrada de novo. O DAV é baixado no cancelamento da OS, na recusa sem taxa (a OS vai para cancelada) e na entrega sem nada cobrado. Se a operação recebeu qualquer pagamento, mesmo estornado depois, o DAV não é baixado: fica em aberto e retido (`holdCode = paid_operation`, com texto). O mesmo vale para o cancelamento da venda que veio de uma OS (devolução). Cancelar o DAV não existe.
- Itens do DAV guardam o tipo (`DavItem.kind`, o mesmo enum do item da OS; nulo no balcão). Peça e item de balcão são mercadoria; serviço e mão de obra não. O Arquivo III não tem campo para isso, então a diferença só serve às regras do ERP (NFC-e automática).
- Retenção do DAV em colunas próprias (`holdCode`, `holdReason`, `heldAt`) e não numa situação nova: para o Arquivo III o DAV retido continua "em aberto", que é o que ele é. A entrega da OS limpa a retenção ao ligar a venda ao DAV: a OS deixou de estar parada, e a rotina seguinte decide de novo com os dados da venda.
- NFC-e automática do § 2º só contra o simulador: exige `FISCAL_DAV_AUTO_EMISSION=simulador`, loja em homologação e o motor confirmando `alvo: "simulador"` em `GET /v1/ambiente`; qualquer dúvida bloqueia. Não emite por suposição: OS sem venda (aparelho na loja), DAV com serviço ou mão de obra, venda com saldo e cadastro fiscal incompleto ficam retidos com o motivo. Orçamento sai com `sem_pagamento` (`tPag 90`) e sem baixa de estoque; a pergunta fica aberta.
- A rotina dos 180 dias conta dias de calendário em America/Sao_Paulo (`davAgeDays`), igual ao resto do sistema; "mais de 180" quer dizer a partir do 181º dia. O aviso começa em 150 dias. A varredura roda a rotina no máximo uma vez por hora, e cada DAV é decidido numa transação própria com a venda e o DAV travados (`FOR UPDATE`), para que duas rodadas não emitam duas notas.
- Nota automática recusada pelo emissor volta o DAV para aberto (`fiscal_data`, com o motivo). A varredura não reenvia; só a rodada manual tenta de novo, depois de corrigido o cadastro. Assim a recusa não vira uma nota rejeitada por hora.
