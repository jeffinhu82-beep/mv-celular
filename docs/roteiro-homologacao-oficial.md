# Roteiro da homologação oficial da NF-e (55) e da NFC-e (65)

**Situação: preparado, não executado.** Nenhum documento foi enviado à SEFAZ. Tudo o que está provado até aqui foi provado contra o simulador do motor, com CNPJs e certificados sintéticos (`sh scripts/fiscal-real.sh`). Simulador não é homologação.

A homologação é o ambiente de testes da SEFAZ (`tpAmb` 2): as notas não têm valor fiscal. Ela prova que a SVRS (que atende SC) aceita o XML, a assinatura, os eventos e a inutilização do motor com o A1 real da loja. Ela **não** prova:

- o credenciamento do PAF-NFC-e, que é outro processo, com laudo;
- a impressão do DANFE, do DANFCE e do DAV na impressora da loja;
- a produção.

## Ordem e dependências

1. **NF-e 55** depende só da loja: inscrição estadual ativa, credenciamento de emissor de NF-e e o A1. Pelo RICMS/SC, Anexo 11, art. 2º, II, o credenciamento é prévio, a pedido, ou automático. Confira no SAT se a loja já está credenciada.
2. **NFC-e 65** em SC depende do PAF-NFC-e. Pelo art. 94 do Anexo 11, a loja só emite NFC-e se cumprir três requisitos:
   - usar um PAF-NFC-e de desenvolvedora credenciada (inciso I);
   - ter a autorização de uso desse PAF no SAT (inciso IV);
   - estar credenciada no DTEC (inciso V).

   Desde 31/01/2025, quem dá à loja a autorização de uso no SAT é a desenvolvedora ("CEI - Manutenção de Autorização de Uso de PAF-NFC-e e de BP-e"). Não há mais TTD para isso. Sem o caminho do PAF decidido (próprio credenciado ou de terceiro), a NFC-e real não sai. Nenhuma fonte oficial diz se a SVRS confere essa autorização também na homologação (pergunta em aberto à SEF/SC).
3. **Rodada pelo ERP** (ponta a ponta): só depois das duas acima, com o sistema no ar e a loja vinculada ao motor em homologação.

Por isso o kit roda a NF-e sozinha quando o `emitente.json` não tem o bloco `nfce`. A primeira rodada real pode ser só da NF-e.

## Dados do emitente (a loja)

| Dado | Para quê | Onde entra | Quem fornece |
| --- | --- | --- | --- |
| CNPJ, razão social, nome fantasia | emitente da nota | `homologacao/emitente.json` do motor; Configurações > Fiscal no ERP | loja |
| Inscrição estadual ativa em SC | emitente (IE) | idem | loja / contador |
| Regime tributário (CRT) e, no regime normal, o grupo IBS/CBS | emitente e item | idem | contador |
| Endereço com código IBGE do município e CEP | emitente | idem | loja |
| Credenciamento de emissor de NF-e (art. 2º, II) | NF-e 55 | SAT | loja / contador |
| Autorização de uso do PAF-NFC-e no SAT e credenciamento no DTEC (art. 94, IV e V) | NFC-e 65 | SAT | desenvolvedora (autorização) e loja (DTEC) |
| Certificado ICP-Brasil com o CNPJ de um estabelecimento da loja (art. 3º, IV; o motor e o kit pedem A1 `.pfx`) e a senha | assinatura e TLS com a SEFAZ | `homologacao/certificado.pfx` e `senha-certificado.txt` (motor); `fiscal certificate` (ERP) | loja |
| CSC de homologação e de produção | QR Code da NFC-e versão 2 | programa "Gestão do CSC" da SEF/SC, com o e-CNPJ; `fiscal csc` no ERP | loja |
| Séries da NF-e e da NFC-e que nenhum outro sistema usa na homologação | numeração | `serie` e `nfce.serie` do `emitente.json`; séries em Configurações > Fiscal | loja |
| Produto de teste com NCM, CFOP, CSOSN ou CST e CST de PIS/COFINS (a definir com o contador) | item da nota | `item` do `emitente.json`; cadastro do produto | contador |
| Autorização por escrito para usar o A1 em homologação | registro | evidências | loja |

Sobre o CSC: o motor monta o QR Code versão 3 (NT 2025.001), que na emissão on-line não usa CSC. A SEF/SC ainda manda gerar os CSC de homologação e de produção. Gere os dois e guarde-os: a rodada oficial é o que prova se a SVRS aceita a versão 3 on-line sem CSC.

## Dados da desenvolvedora (separados dos da loja)

| Dado | Para quê | Onde entra |
| --- | --- | --- |
| CNPJ, contato (nome), e-mail e telefone do responsável técnico | grupo `infRespTec` da NF-e e da NFC-e. O Anexo 11, art. 2º-A, torna a identificação obrigatória. A Circular SEF/DIAT 04/2020 (rejeições 972 e 973) fala em produção desde 11/05/2020. Que a homologação também rejeite sem o grupo é inferência: preencha na rodada oficial para não depender dela | `homologacao/responsavel-tecnico.env` do motor (`RESP_TEC_CNPJ`, `RESP_TEC_CONTATO`, `RESP_TEC_EMAIL`, `RESP_TEC_FONE`) |
| CSRT (`idCSRT`, `hashCSRT`) | não obrigatório em SC pela Circular de 2020. Falta confirmar hoje. O motor não gera CSRT | – |
| Nome comercial, versão e data da versão do PAF-NFC-e | `verProc` e `obsFisco` da nota da loja usuária do PAF; U3 e D3 do Menu Fiscal | `homologacao/paf.env` do motor (`PAF_NOME`, `PAF_VERSAO`); `PAF_*` do ERP |
| Razão social, IE, IM, endereço, telefone e responsável | U2 e D2 do Menu Fiscal; credenciamento | `PAF_DESENVOLVEDORA_*` do ERP e do motor |
| Arquitetura do banco e do sistema, e o provedor de nuvem | `arqBD` e `arqSist` do Menu Fiscal | `PAF_ARQUITETURA_*`, `PAF_PROVEDOR_NUVEM` |
| e-CNPJ da desenvolvedora | assina o PDF do pedido de credenciamento (Ato DIAT 54/2026, art. 5º) | fora do sistema |
| Documentos do credenciamento | Ato DIAT 54/2026, art. 4º: DTEC, termo de compromisso (Anexo Único do Ato DIAT 62/2026), termo do Anexo IV (SAT), certidão simplificada com menos de 30 dias, documentos de identidade, DARE da receita 2119 | `cadastropaf@sef.sc.gov.br` |
| Laudo de Conformidade à Legislação (LCL) | órgão técnico da lista da Portaria SEF 452/2025. O modelo do LCL é o Anexo I do Ato DIAT 56/2026, e o Anexo II é o roteiro de análise funcional do PAF-NFC-e. Prazo para desenvolvedora nova: item 4 do "A conferir" do checklist do motor | fora do sistema |

O detalhe do credenciamento do PAF está em `motor-fiscal/docs/checklist-paf.md`.

## Certificados de confiança (`homologacao/ac-sefaz.pem`)

| AC | Para quê | Onde baixar | Como conferir |
| --- | --- | --- | --- |
| AC Raiz Brasileira v10 (ICP-Brasil) | TLS da SVRS (NF-e e NFC-e de SC) | `https://acraiz.icpbrasil.gov.br/credenciadas/RAIZ/ICP-Brasilv10.crt`, link da página do repositório do ITI | A página do ITI (atualizada em 16/12/2026) não publica impressão digital. Confira o assunto, o número de série e a validade com `openssl x509 -inform DER -noout -subject -serial -dates -fingerprint -sha256`, guarde o SHA-256 nas evidências e compare com o pacote que já está no motor de produção |
| GlobalSign Root R46 | TLS do Ambiente Nacional (`hom1` e `www1.nfe.fazenda.gov.br`: coleta e manifestação) | `https://secure.globalsign.com/cacert/rootr46.crt` | Página da GlobalSign: SHA-1 `53:A2:B0:4B:CA:6B:D6:45:E6:39:8A:8E:C4:0D:D2:BF:77:C3:A2:90`, série `11:D2:BB:B9:D7:23:18:9E:40:5F:0A:9D:2D:D0:DF:25:67:D1`. O SHA-256 está no `LEIAME.md` do kit, conferido em 16/12/2026 |

O motor confia só nesse pacote (`SEFAZ_CA_BUNDLE`), nunca no repositório do sistema operacional.

## Rodada 1: kit do motor, direto na SVRS

Na máquina da desenvolvedora, na pasta `motor-fiscal/`, com os arquivos em `homologacao/` (fora do git e do Docker):

| Arquivo | Obrigatório |
| --- | --- |
| `emitente.json` (cópia de `apps/kit-homologacao/exemplo/emitente.json` com os dados da loja; sem o bloco `nfce` enquanto a NFC-e não estiver liberada) | sim |
| `certificado.pfx` e `senha-certificado.txt` (`chmod 600`) | sim |
| `ac-sefaz.pem` | sim |
| `responsavel-tecnico.env` | sim em SC (obrigatório em produção; na homologação, por precaução) |
| `paf.env` | só com `"pafNfce": true` no emitente (loja usuária do PAF) |

```sh
sh scripts/homologar.sh oficial
```

O script sobe um `motor-dfe-oficial` só para a rodada, apontado para a homologação da SVRS, e o para no fim. A produção continua trancada (`SEFAZ_PRODUCAO_LIBERADA` desligado). O kit recusa o CNPJ de exemplo.

Os passos (detalhe em `apps/kit-homologacao/LEIAME.md`):

- NF-e: 9 passos. Status, emissão, DANFE, consulta, carta de correção, emissão para cancelar, cancelamento, consulta da cancelada e inutilização.
- NFC-e: 8 passos, com o bloco `nfce`. Status, emissão on-line sem destinatário, DANFCE, consulta, emissão para cancelar, cancelamento logo depois da autorização (o prazo é de 30 minutos), consulta da cancelada e inutilização. A NFC-e não tem carta de correção.

Cada rodada gasta 3 números de cada modelo. O `saida/homologacao/oficial/numeracao.json` não pode ser apagado.

Endereços da homologação, conferidos em 20/12/2026:

- NF-e: `https://nfe-homologacao.svrs.rs.gov.br/ws/...`;
- NFC-e: `https://nfce-homologacao.svrs.rs.gov.br/ws/...`;
- consulta do QR Code: `https://hom.sat.sef.sc.gov.br/nfce/consulta?p=` (o mesmo prefixo que o motor gerou no ensaio).

## Rodada 2: pelo ERP, ponta a ponta

Com o sistema no ar, a loja vinculada ao motor (`fiscal link`, `fiscal certificate`, `fiscal csc`) e o ambiente em homologação (o padrão), rode estes casos. São os mesmos do ensaio `sh scripts/fiscal-real.sh`, agora com a SEFAZ de verdade:

| Caso | O que conferir |
| --- | --- |
| Venda no PDV com NFC-e | autorizada, aviso do motor recebido, um pagamento e um movimento de estoque; consulta da chave pelo QR Code no portal de SC |
| Venda para CNPJ, com NF-e 55 | destinatário completo, DANFE, carta de correção |
| Cancelamento da venda em até 30 min | NFC-e cancelada na SEFAZ, venda desfeita uma vez só |
| Rejeição seguida de inutilização e nova emissão | número inutilizado e nota nova com outro número |
| Orçamento de balcão convertido em venda | `#DAV <número>` no `infCpl` da nota autorizada; Arquivo III com o DAV faturado (`E`) e a alteração no D6 |
| Menu Fiscal | Arquivo I e Arquivo III assinados com o A1 da loja; exportação dos XML do dia |
| Impressão | DANFCE na impressora térmica da loja (largura, QR Code legível pelo celular, consulta abrindo); DAV impresso com o aviso |

A contingência não se força na SEFAZ real: fica provada só no simulador.

## Evidências

| Evidência | O que prova |
| --- | --- |
| `relatorio.md` do kit e a pasta da rodada (XMLs assinados e autorizados, eventos, inutilizações) | o que a SVRS respondeu, com código e protocolo |
| DANFE e DANFCE em PDF | que o motor **gerou** o PDF. Não prova a impressão |
| Foto ou digitalização do DANFCE e do DAV impressos na impressora da loja, com a data e o modelo da impressora | impressão **conferida em equipamento físico** |
| Consulta da chave no portal de homologação de SC pelo QR Code | que a nota existe na SEFAZ |
| Arquivos I e III do Menu Fiscal, e o zip dos XML | Menu Fiscal com dados reais |
| Commit do motor e do ERP, data e hora da rodada, quem rodou | rastreabilidade |
| SHA-256 das ACs do `ac-sefaz.pem` | o pacote de confiança usado |

Nunca entram nas evidências: o `.pfx`, a senha, o token do CSC, chaves de API e segredos do webhook. Antes de arquivar, procure por `pfx`, `senha`, `token` e `BEGIN` em tudo.

## Responsáveis

| Item | Responsável |
| --- | --- |
| IE, credenciamento de NF-e, DTEC, A1, CSC, autorização por escrito | loja |
| Regime, CST, CSOSN, NCM, CFOP e PIS/COFINS do produto de teste | contador |
| Caminho do PAF, credenciamento, LCL, autorização de uso no SAT, `PAF_*`, `RESP_TEC_*` | desenvolvedora (você) |
| Rodar o kit e o ERP, guardar as evidências | desenvolvedora (você) |
| Dúvidas de leiaute e de prazo | SEF/SC (`cadastropaf@sef.sc.gov.br`) |

## O que não fazer

- Não ligar `SEFAZ_PRODUCAO_LIBERADA` nem `FISCAL_PRODUCTION_ALLOWED` para a homologação.
- Não pôr `homologacao/`, o `.pfx` ou a senha no git, no chat ou em log.
- Não rodar o kit oficial com o CNPJ de exemplo (o kit recusa).
- Não apagar o `numeracao.json` do alvo oficial.
- Não tratar o resultado do simulador como homologação.

## Fontes conferidas em 20/12/2026

| Requisito | Fonte | Versão ou data | Situação |
| --- | --- | --- | --- |
| Credenciamento de emissor de NF-e, prévio ou automático | RICMS/SC, Anexo 11, art. 2º, II (https://legislacao.sef.sc.gov.br/html/regulamentos/icms/ricms_01_11.htm) | página de 03/12/2026 | confirmado; a página indica "redação passada", então confira o texto vigente |
| Requisitos da NFC-e: PAF de desenvolvedora credenciada, autorização de uso no SAT, DTEC | idem, art. 94, I, IV e V | idem | confirmado |
| Credenciamento da NFC-e dado pela desenvolvedora no SAT, sem TTD desde 31/01/2025 | https://www.sef.sc.gov.br/saiba-mais/nfc-e-nota-fiscal-de-consumidor-eletronica e https://www.sef.sc.gov.br/noticias/fazenda-dispensa-contribuinte-do-credenciamento-para-emissao-de-nfce-e-bpe-em-sc | 11/09/2026 e 10/12/2024 | confirmado |
| CSC de homologação e produção, gerado com o e-CNPJ | SEF/SC, "Webservice da NFC-e, URL do QR Code e da consulta em SC" (https://www.sef.sc.gov.br/api/download?id=1398&nomeArquivo=WEBSERVICE_DA_NFC_E_URL_DO_QR_CODE_E_DA_CONSULTA_EM_SC.pdf); programa em https://tributario.sef.sc.gov.br/tax.NET/Sat.Dfe.NFCe.Web/GestaoDeCscs.aspx | 07/06/2021 | confirmado |
| QR Code versão 3 | NT 2025.001, v1.01 listada em https://dfe-portal.svrs.rs.gov.br/Nfe/Documentos | 26/06/2025 | só a v1.01 confirmada; a versão vigente e a dispensa do CSC na on-line não foram confirmadas em fonte oficial (o Portal Nacional não abriu) |
| Responsável técnico obrigatório | RICMS/SC, Anexo 11, art. 2º-A; Circular SEF/DIAT 04/2020 (https://sef.sc.gov.br/api-portal/Documento/Ver/1352) | 03/12/2026 e 03/03/2020 | confirmado para a produção; na homologação, não confirmado; CSRT não obrigatório em 2020 (falta confirmar hoje) |
| Endereços de homologação da NF-e e da NFC-e | https://dfe-portal.svrs.rs.gov.br/Nfe/Servicos e https://dfe-portal.svrs.rs.gov.br/Nfce/Servicos | página sem data | confirmado |
| QR Code e consulta em homologação e produção | PDF id=1398 da SEF/SC | 07/06/2021 | confirmado |
| Certificado ICP-Brasil com o CNPJ de um estabelecimento do emitente | RICMS/SC, Anexo 11, art. 3º, IV | 03/12/2026 | confirmado |
| AC Raiz v10 | https://www.gov.br/iti/pt-br/assuntos/repositorio/repositorio-ac-raiz | atualizada em 16/12/2026 | confirmado, sem impressão digital publicada |
| GlobalSign Root R46 | https://support.globalsign.com/ca-certificates/root-certificates/globalsign-root-certificates | página sem data | confirmado (SHA-1 e série) |
| LCL (Anexo I) e roteiro de análise funcional do PAF-NFC-e (Anexo II) | Ato DIAT 56/2026, citado na página https://www.sef.sc.gov.br/saiba-mais/nfc-e-nota-fiscal-de-consumidor-eletronica | anexos de 16/09/2026, segundo a página | citado pela página da SEF/SC; o texto do ato não foi aberto |
| Roteiro oficial de casos para a NF-e e a NFC-e | – | – | não encontrado; o único roteiro oficial é o de análise funcional do PAF (Ato DIAT 56/2026, Anexo II) |
| Atos de SC depois de 01/11/2026 sobre PAF ou NFC-e | Atos DIAT 54, 62 e 63/2026 em legislacao.sef.sc.gov.br | – | nada novo encontrado; os atos a partir do 64/2026 não foram consultados |

Não reconfirmado hoje, porque o Portal Nacional da NF-e (`nfe.fazenda.gov.br`) não abriu (erro de certificado):

- a Relação de Serviços Web;
- a versão vigente da NT 2025.001 e da NT 2018.005.
