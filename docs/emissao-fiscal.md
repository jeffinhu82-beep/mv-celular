# Emissão fiscal (NFC-e e NF-e pelo motor fiscal)

O ERP não assina nem transmite nota. Ele monta a NFC-e (ou a NF-e, na venda para empresa) a partir da venda e entrega ao motor fiscal (`motor-fiscal/`), que guarda o certificado A1 e o CSC da empresa, assina, envia à SEFAZ e avisa o resultado por webhook.

A loja é uma empresa no motor. A chave da empresa (`mfk_`) e o segredo do webhook ficam no banco, selados com a `SECRET_ENCRYPTION_KEY` da instalação. O token do integrador (`mfi_`) só existe no ambiente do servidor. Nada disso passa pelo navegador.

Tudo vem desligado: sem `FISCAL_MOTOR_URL` a loja funciona exatamente como antes, sem nota, sem Menu Fiscal e sem DAV.

## Variáveis do servidor

| Variável | O que é |
| --- | --- |
| `FISCAL_MOTOR_URL` | Endereço da API do motor. Vazio desliga a emissão em toda a instalação |
| `FISCAL_INTEGRATOR_TOKEN` | Token `mfi_` do integrador, usado só para criar e configurar empresas |
| `FISCAL_WEBHOOK_URL` | Endereço público do aviso: o domínio da loja com `/api/fiscal/webhook` (ex.: `https://loja.seudominio.com.br/api/fiscal/webhook`) |
| `FISCAL_PRODUCTION_ALLOWED` | `true` libera o ambiente de produção. Sem isso, só homologação |
| `FISCAL_MOTOR_TIMEOUT_MS` | Tempo máximo de cada chamada ao motor (padrão 10000) |
| `FISCAL_DAV_AUTO_EMISSION` | `simulador` liga a NFC-e automática dos DAV com mais de 180 dias, só contra o simulador. Qualquer outro valor (ou vazio) deixa só o aviso |
| `PAF_NOME`, `PAF_VERSAO`, `PAF_DATA_VERSAO` | Nome comercial do PAF-NFC-e, versão e data da última atualização (AAAA-MM-DD). Os mesmos `PAF_NOME`/`PAF_VERSAO` do motor |
| `PAF_DESENVOLVEDORA_CNPJ`, `_RAZAO_SOCIAL`, `_IE`, `_IM`, `_ENDERECO`, `_TELEFONE`, `_RESPONSAVEL` | Empresa desenvolvedora, mostrada no Menu Fiscal. CNPJ e razão social obrigatórios; os mesmos do motor |
| `PAF_ARQUITETURA_BANCO`, `PAF_ARQUITETURA_SISTEMA` | `local`, `interno`, `corporativo` ou `nuvem` (Req. VI, I, c e d). Vão no `arqBD`/`arqSist` do XML do Menu Fiscal |
| `PAF_PROVEDOR_NUVEM` | Provedor, obrigatório com `nuvem` (Req. VI, § 5º) |

Os `PAF_*` são do programa, não da loja. Vazios, o Menu Fiscal e o DAV ficam desligados. Preenchidos pela metade, a API não sobe. Os valores reais dependem do caminho do PAF (próprio credenciado ou de terceiro), que ainda não está decidido.

O domínio do webhook precisa estar liberado para o integrador no motor (`PUT /v1/admin/integradores/:id/dominio-webhook`), senão o motor recusa o endereço.

## Ligar a emissão

1. No servidor, as variáveis acima no ambiente da API (no Dokploy: app Loja > Environment), com `FISCAL_PRODUCTION_ALLOWED=false`, e um deploy. O domínio do `FISCAL_WEBHOOK_URL` precisa estar liberado para o integrador no motor.
2. Na loja, Configurações > Fiscal: CNPJ, emitente, endereço, séries e CST de PIS/COFINS (do contador). O ambiente começa em homologação.
3. No servidor, vincular a loja ao motor, enviar o certificado e o CSC e conferir. A senha e o token entram pela entrada padrão, sem ficar no histórico do shell nem na linha de comando:

   ```sh
   API=$(docker ps --format '{{.Names}}' | grep -- '-api-1$' | grep loja)
   docker exec "$API" pnpm exec tsx scripts/fiscal.ts link

   docker cp certificado.pfx "$API":/tmp/certificado.pfx
   read -rs SENHA; printf '%s' "$SENHA" | docker exec -i "$API" pnpm exec tsx scripts/fiscal.ts certificate /tmp/certificado.pfx; unset SENHA
   docker exec "$API" rm /tmp/certificado.pfx

   read -rs CSC; printf '%s' "$CSC" | docker exec -i "$API" pnpm exec tsx scripts/fiscal.ts csc <id do CSC>; unset CSC
   docker exec "$API" pnpm exec tsx scripts/fiscal.ts status
   ```

   Apague o `.pfx` do servidor depois. Em desenvolvimento, os mesmos comandos são `pnpm --filter @loja/api fiscal <comando>` (com `FISCAL_CERT_PASSWORD` e `FISCAL_CSC_TOKEN` aceitos no lugar da entrada padrão).

4. Cadastro dos produtos: NCM, CFOP, unidade, origem e CSOSN (do contador). Com a emissão ligada, venda com item sem esses campos é recusada antes de gravar.
5. Configurações > Fiscal > "Emitir NFC-e nas vendas do PDV".

Trocar de homologação para produção: desligue a emissão na loja, confira que não há nota aguardando envio e rode `fiscal environment producao` (exige `FISCAL_PRODUCTION_ALLOWED=true`). A troca de CNPJ e de ambiente de loja vinculada não é feita pela tela.

## Como a venda vira nota

- A venda grava, na mesma transação, a intenção de emissão (`FiscalEmission`) com o pedido congelado. O `id` da intenção é o `idIntegracao` no motor.
- Depois do commit, a API envia na hora. Se o motor não responde, o varredor (a cada 15 s) tenta de novo com espera crescente; antes de reenviar, consulta o motor pelo `idIntegracao` para não duplicar.
- O PDV manda um `requestId` por carrinho: clique duplo, repetição e queda de conexão devolvem a mesma venda.
- O aviso do motor é conferido pela assinatura (Standard Webhooks, corpo cru, janela de 5 min), descartado se repetido (`FiscalWebhookEvent`) e só aplicado depois de reler a nota no motor com a chave da loja. Evento de outra empresa é ignorado.
- Nota em contingência gera outro documento para a mesma venda; o DANFCE de contingência sai na hora.

## NFC-e ou NF-e

- O modelo sai do comprador, e o operador não escolhe (Ato DIAT 54/2026, Anexo II, Requisito IV, II): venda sem comprador ou com CPF sai em NFC-e (modelo 65); comprador com CNPJ, ou com CPF e inscrição estadual de produtor, sai em NF-e (modelo 55). O destinatário entra pelo botão "NF-e para empresa (CNPJ)" no PDV; se ali vier um CPF sem inscrição, a nota sai em NFC-e com o CPF e o nome. Em SC, comprador com CNPJ não recebe NFC-e, e o motor recusa.
- A NF-e precisa do destinatário completo: CNPJ ou CPF, nome, situação da inscrição estadual (contribuinte com o número, isento ou não contribuinte), consumidor final ou não, e endereço com código IBGE do município e CEP. A loja precisa da série da NF-e em Configurações > Fiscal.
- Por enquanto só para o mesmo estado da loja. Venda para outro estado depende do CFOP interestadual e do DIFAL, que o contador ainda não definiu, e é recusada antes de gravar.
- Serviço não sai em nenhuma das duas: elas são só de mercadorias. Serviço vai em NFS-e, que ainda não está ligada.

## Depois da venda

Tudo pelo detalhe da venda, para quem tem `fiscal.manage` (quem não tem pede autorização na hora). Cada pedido grava quem pediu, o motivo e o resultado da SEFAZ, e entra na auditoria.

| Situação da nota | Ação | O que acontece |
|---|---|---|
| Autorizada | Cancelar a venda | Dentro do prazo (NFC-e: 30 min depois da autorização), o ERP pede o cancelamento da nota ao motor **antes** de desfazer a venda. Se o motor recusa (prazo vencido, por exemplo), a venda não é cancelada e a tela mostra o motivo. Quem tem `fiscal.manage` pode cancelar a venda mesmo assim: a nota continua valendo na SEFAZ e a venda fica "divergente", à vista no detalhe. |
| Autorizada | Cancelar só a nota | Mesma regra do prazo; a venda continua e pode ganhar outra nota ("Emitir a nota de novo"). |
| Rejeitada | Inutilizar o número | O número rejeitado é inutilizado na SEFAZ. Depois, "Emitir a nota de novo" gera outra nota, com outro número, para a mesma venda. |
| Rejeitada | Emitir de novo sem inutilizar | Possível, mas o número rejeitado continua a inutilizar. |

A SEFAZ aceita a inutilização até o dia 10 do mês seguinte ao da emissão (Ajuste SINIEF 07/05, cl. 14ª; RICMS/SC, Anexo 11, art. 108). O detalhe da venda mostra essa data ao lado de "Inutilizar número", também nas tentativas anteriores. Em Configurações > Fiscal, a lista "Números rejeitados a inutilizar" junta todos os números ainda não inutilizados do ambiente atual da loja, com link para a venda: em aviso enquanto o mês da emissão não virou, em vermelho depois da virada do mês ou com o prazo vencido.
| NFC-e de contingência rejeitada | Corrigir e reenviar | Não se inutiliza: o cupom já foi entregue. O ERP remonta a nota da venda e o motor reassina com a mesma chave. |
| NF-e autorizada | Carta de correção | Texto de 15 a 1000 caracteres. Não existe carta de correção na NFC-e. |
| Ainda não enviada (emissão pausada) | Cancelar a venda | A intenção é retirada (`withdrawn`) e nunca chega ao motor. |
| Na fila do motor | Cancelar a venda | Recusado até o motor responder (409 `FISCAL_IN_FLIGHT`). |

- O motor fora do ar no momento do cancelamento devolve 503 e nada muda. A SEFAZ fora do ar não é a mesma coisa: o motor aceita o pedido, o evento fica pendente e a situação mostra "Cancelamento da nota em andamento".
- Se a SEFAZ rejeita o cancelamento depois que a venda já foi desfeita, a venda fica "divergente" com o motivo, e o botão de cancelar a nota volta.
- Na contingência, o próprio motor resolve a nota original (cancelamento por substituição ou inutilização). O evento chega por webhook; se o aviso se perder, a varredura busca os eventos da original nas 48 h seguintes.
- Nenhuma dessas ações repete estorno, estoque ou pagamento: o cancelamento comercial continua sendo um só, e a nova emissão usa a mesma venda.

## Menu Fiscal (PAF-NFC-e)

Botão "MENU FISCAL" ("MF" no celular) no cabeçalho de todas as telas, para qualquer usuário logado, sem permissão nem senha extra (Req. VI, caput). A tela de login mostra "MENU FISCAL INACESSÍVEL NESTA TELA" (§ 1º). O botão aparece quando a instalação tem os `PAF_*` e a loja está vinculada ao motor, mesmo com a emissão desligada, para os arquivos das notas antigas continuarem acessíveis.

- **Identificação** (Req. VI, I): desenvolvedora, programa, versão e data, arquitetura e provedor, lidos dos `PAF_*`. A tela lê os `PAF_*` do ERP, mas os registros U2 e U3 do arquivo assinado e o `verProc` das notas saem dos `PAF_*` do motor: `PAF_NOME`, `PAF_VERSAO` e `PAF_DESENVOLVEDORA_*` têm de ser iguais nos dois, e quem troca a versão troca nos dois no mesmo deploy. O ensaio contra o motor real confere o U2 e o U3 contra a identificação do ERP.
- **Registros do PAF** (Arquivo I, Req. VI, II): `POST /api/menu-fiscal/registros` com período opcional e estoque total ou parcial (código ou descrição; um código numérico que existe pega só aquele produto). O ERP monta os P2 (todas as mercadorias ativas) e os E2 (as que controlam estoque) e o motor gera U1 a N2, ordena e assina com o A1 da loja. O XML sai como download.
  - Produto sem algum campo da tabela de mercadorias (NCM, unidade, IPPT, CST e alíquota do ICMS, CST e `cClassTrib` do IBS/CBS, alíquotas do IBS) impede o arquivo (422 `PAF_INCOMPLETE`, com a lista). Nada é preenchido por conta própria (Req. VII, § 4º).
  - O estoque do E2 é o da abertura do dia: o momento da primeira nota emitida na data (a venda que a originou, se for do mesmo dia). Sem nota no dia, é o estoque atual. A conta é o saldo menos os movimentos desde esse instante.
- **XML das notas** (Req. VI, IX): `GET /api/menu-fiscal/exportacao?model=65|55&from&to` repassa em fluxo o zip do motor, com o total em `X-Total-Arquivos`.
- **Controle dos DAV** (Arquivo III, Req. VI, III): `POST /api/menu-fiscal/davs` com período opcional (pela data de emissão do DAV) e situação (`all`, `open`, `invoiced`, `closed`). O ERP monta D1 a D6 e o motor só assina (`POST /v1/menu-fiscal/arquivos`, `arquivo: "III"`). O D1 sai do emitente da loja (CNPJ, IE e razão social; a loja não tem inscrição municipal cadastrada, então o campo sai em branco); D2 e D3 saem dos `PAF_*`. Entram os DAV de orçamento e de OS. A tela avisa os DAV em aberto a partir de 150 dias e destaca os de mais de 180. **Requisições externas** (Arquivo II): não se aplica.

## DAV (orçamento de balcão e OS)

Só com o Menu Fiscal ligado (`PAF_*` preenchidos e loja vinculada ao motor). Sem ele, o orçamento e a OS continuam como antes.

- **Emissão**: todo orçamento de balcão (`POST /api/quotes`) ganha um DAV (`Dav`) com número de 10 dígitos (contador `dav`, único), título "ORÇAMENTO", cliente e itens congelados (`DavItem`, com o código do produto e os campos fiscais do P2). O orçamento impresso mostra o número do DAV e o aviso "NÃO É DOCUMENTO FISCAL..." em negrito (Req. V, I, a).
- **OS**: o primeiro orçamento com itens de uma OS (`PUT /api/service-orders/:id/items`) emite um DAV "ORDEM DE SERVIÇO" na mesma numeração, ligado à OS (`Dav.serviceOrderId`). Cada item guarda o tipo (`DavItem.kind`: peça, serviço ou mão de obra); peça é mercadoria, serviço e mão de obra não. Salvar o orçamento de novo revisa o mesmo DAV (log `A`, `I` e `E`). A entrega liga a venda ao mesmo DAV, revisado para as linhas cobradas, sem criar outro. Enquanto a OS não é entregue, as peças só ficam reservadas (`reservedInOpenOrders`); o estoque baixa uma vez, na entrega.
- **OS antiga**: OS que já tinha itens antes do Menu Fiscal não ganha DAV, nem ao ser editada ou entregue.
- **Financeiro fora do DAV**: sinal, saldo, estorno e recebimento continuam em `Payment` e `CashMovement`, ligados à OS ou à venda. O DAV não tem valor pago, saldo nem pagamento ligado (Req. V, II). A ficha da OS mostra o DAV com a situação, a idade e, se houver, o motivo de ele estar retido.
- **Conversão do orçamento de balcão**: a venda feita a partir do orçamento confere os itens contra o DAV. Item com quantidade, preço ou desconto diferente gera log `A` (com a quantidade e o preço de antes), item novo gera `I` (entra no D5 com a data de inclusão) e item retirado gera `E` (fica no D5 marcado como cancelado). Os totais do DAV passam a ser os da venda. O DAV fica "com nota" (`E`) quando a venda grava a intenção da nota; sem emissão ligada, fica em aberto. O `infCpl` da nota leva `Venda V-000123 #DAV 0000000042`.
- **Baixa sem pagamento**: cancelar o orçamento, cancelar a OS, recusar o orçamento da OS sem taxa ou entregar a OS sem nada cobrado baixa o DAV com o motivo, quem baixou e quando. O motivo do cancelamento da OS vem do campo "Motivo" da confirmação no quadro.
- **Nada de baixa depois de pagamento** (§ 1º, III, d): se a operação recebeu qualquer pagamento (sinal parcial, taxa de diagnóstico, pagamento depois estornado), o DAV não é baixado. Ele fica em aberto e retido (`holdCode = paid_operation`), com a explicação, fora da NFC-e automática. Desistência e devolução estornam o dinheiro no caixa como sempre; o DAV não muda.
- **Depois do DF-e** (§ 1º, III, a e b): DAV "com nota" não é revisado, baixado, reemitido nem convertido de novo (409 `DAV_LOCKED`), inclusive o cancelamento do orçamento.
- **Sem exclusão nem cancelamento**: não há rota para apagar ou cancelar DAV, e o banco recusa apagar o DAV (itens e log apontam para ele), o orçamento ou a OS que têm DAV.
- **180 dias**: o Menu Fiscal avisa a partir de 150 dias e lista os DAV com mais de 180. A NFC-e automática do § 2º só roda contra o simulador (abaixo).
- **Fora do DAV, por enquanto**: pedidos, pré-venda, mesclar ou separar DAV.
- Orçamento de antes do Menu Fiscal não ganha DAV, nem na conversão: os itens originais dele já não existem (a conversão sempre reaproveitou a linha do orçamento), e um D5 inventado seria pior que nenhum.

### NFC-e automática dos DAV com mais de 180 dias (só simulador)

`POST /api/menu-fiscal/davs/aging` (permissão `fiscal.manage`, botão "Rodar a rotina no simulador" no Menu Fiscal) e a varredura fiscal (no máximo uma vez por hora) rodam a mesma rotina. Ela só começa com tudo isto, senão recusa com 409 e o motivo:

- `FISCAL_DAV_AUTO_EMISSION=simulador` na instalação (`DAV_AUTO_DISABLED`);
- loja emitindo (`DAV_AUTO_NOT_ISSUING`) e não pausada (`DAV_AUTO_PAUSED`);
- loja em homologação e o motor respondendo `GET /v1/ambiente` com `alvo: "simulador"`; produção, alvo oficial ou alvo desconhecido bloqueiam (`DAV_AUTO_OFFICIAL`); motor fora do ar também (`DAV_AUTO_UNREACHABLE`).

Para cada DAV em aberto com mais de 180 dias (dias de calendário no fuso da loja; 180 não entra, 181 entra):

- já tem nota da venda (pendente, na fila ou autorizada): só marca o DAV como "com nota" (reconciliação, sem outro envio);
- OS sem venda (aparelho na loja): retém, sem nota (depende do contador);
- tem serviço ou mão de obra: retém, sem nota (serviço é NFS-e, que não está ligada);
- venda com saldo a receber: retém (depende do contador);
- cadastro fiscal incompleto: retém com a lista do que falta;
- operação com pagamento (`paid_operation`): não toca;
- só mercadoria e tudo certo: grava a intenção da NFC-e (`infCpl` com `NFC-e emitida pelo sistema: #DAV n em aberto há mais de 180 dias`), marca o DAV e envia depois do commit. Orçamento sai com `sem_pagamento` (`tPag 90`), sem baixar estoque e sem virar venda (forma a confirmar com o contador); venda paga sai com os próprios pagamentos.

Quando a OS retida é entregue, a venda entra no mesmo DAV e a retenção sai; a rodada seguinte decide de novo.

Nota recusada pelo emissor (inválida, retirada ou rejeitada) volta o DAV para aberto, retido como `fiscal_data` com o motivo. A varredura não reenvia esse DAV; depois de corrigido o cadastro, quem roda a rotina pelo botão tenta de novo. Reexecutar não gera outra nota (o DAV e a venda ficam travados com `FOR UPDATE` durante a decisão). Tudo vai para a auditoria (`dav.auto_emitted`, `dav.auto_held`, `dav.aging_run`).

O código numérico do produto (`Product.code`, sequencial e único) é o `cProd` da nota e o código do P2 e do E2. As alíquotas do PAF ficam em basis points (1700 = 17,00%), o mesmo formato do campo de 4 posições com 2 decimais. O IAT é sempre `A`: o sistema arredonda (meio para cima), não trunca.

Cada arquivo gerado fica na auditoria (`fiscal.menu_fiscal_file`) com o período e as quantidades.

No ensaio contra o motor real, o teste confere a assinatura do XML sem biblioteca de XML: canoniza o `SignedInfo` e o arquivo (C14N, que é o que o motor declara), confere o digest SHA-256 e a assinatura RSA-SHA256 com o certificado do `KeyInfo`, e confere que o titular do certificado é o CNPJ da loja. Também confere que o U1, as chaves dos J1 e N1 e os nomes do zip são só da própria loja.

## Pausa

Se a chave da empresa não abre (banco restaurado numa instalação com outra `SECRET_ENCRYPTION_KEY`), a emissão pausa sozinha: as vendas continuam e as notas ficam aguardando. Para retomar, confira com o motor e use Configurações > Fiscal > "Retomar emissão".

Restaurar um backup no mesmo servidor não pausa. O motor não duplica nota (o `idIntegracao` é único por empresa), mas as notas emitidas depois do backup continuam no motor e não voltam para o ERP junto com as vendas perdidas. Depois de uma restauração, confira `fiscal status` e a exportação dos XML do período no Menu Fiscal.

## Testes

- `test/fiscal.test.ts`, `test/fiscal-payload.test.ts` e `test/fiscal-actions.test.ts` (NF-e, cancelamento, inutilização, carta de correção, contingência, nova emissão) usam o motor de mentira (`test/fake-motor.ts`).
- `test/menu-fiscal.test.ts` (API do Menu Fiscal, abertura do dia, estoque parcial, recusas do motor) e `packages/shared/test/paf.test.ts` (posições do P2 e do E2) usam o motor de mentira. A jornada pela tela, com os downloads, é `apps/web/e2e/menu-fiscal.spec.ts`: o servidor do E2E sobe o motor de mentira com a loja vinculada e a emissão desligada (`E2E_FAKE_MOTOR=1`, `scripts/e2e-fiscal.ts`).
- `test/fiscal-real.test.ts` roda contra o motor de verdade com o simulador da SEFAZ (`FISCAL_REAL_MOTOR_URL`), pulado quando a variável não existe. O jeito reproduzível é `sh scripts/fiscal-real.sh` na raiz do repositório, com o repositório do motor ao lado (`../motor-fiscal`) ou em `MOTOR_FISCAL_DIR`: sobe uma pilha nova e isolada do motor (`-p motor-fiscal-erp-<data>`, API em `127.0.0.1:3720` e controle do simulador em `3721`), copia os certificados de teste, roda o arquivo e deixa as evidências num JSON. Os casos cobrem a NFC-e e a NF-e da loja, os eventos, a contingência, o Menu Fiscal (Arquivo I) e o DAV: orçamento convertido com `#DAV` no `infCpl` autorizado e Arquivo III assinado pelo motor com o DAV faturado. Cada rodada cria a empresa sintética no motor, então cada uma precisa de uma pilha nova (`FISCAL_REAL_PROJETO` e `FISCAL_REAL_PORTA_API` trocam o nome e as portas). O caso da contingência espera os 4 minutos que o motor aguarda antes de resolver a original, então a rodada leva uns 6 minutos.
- Sucesso no simulador não é homologação. O roteiro da homologação oficial está em `docs/roteiro-homologacao-oficial.md`.
