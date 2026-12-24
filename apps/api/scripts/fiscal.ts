import { readFile } from 'node:fs/promises';
import { loadConfig } from '../src/config.ts';
import { createPrisma } from '../src/db.ts';
import { loadFiscalConfig } from '../src/fiscal/emission.ts';
import { changeEnvironment, companyStatus, FiscalLinkError, linkFiscalCompany, sendCertificate, sendCsc, webhookUrlFor, type LinkTarget } from '../src/fiscal/link.ts';
import { SINGLE_STORE_SLUG } from '../src/fiscal/secrets.ts';

const config = loadConfig();
const USAGE = `Uso:
  fiscal status
  fiscal link
  fiscal certificate <arquivo.pfx>     (senha em FISCAL_CERT_PASSWORD ou pela entrada padrão)
  fiscal csc <id do CSC>                (token em FISCAL_CSC_TOKEN ou pela entrada padrão)
  fiscal environment <homologacao|producao>`;

async function secretFrom(variable: string): Promise<string | null> {
  const fromEnv = process.env[variable];
  if (fromEnv) return fromEnv;
  if (process.stdin.isTTY) return null;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const value = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  return value || null;
}

function storeTarget(): { target: Omit<LinkTarget, 'webhookUrl'>; close: () => Promise<void> } {
  if (!config.fiscal) throw new FiscalLinkError('FISCAL_MOTOR_URL não está configurado.', 'NO_MOTOR');
  const db = createPrisma(config.databaseUrl);
  return { target: { db, secretKey: config.secretEncryptionKey, slug: SINGLE_STORE_SLUG, platform: config.fiscal }, close: () => db.$disconnect() };
}

function withWebhook(target: Omit<LinkTarget, 'webhookUrl'>): LinkTarget {
  const webhookUrl = webhookUrlFor(target.platform, target.slug);
  if (!webhookUrl) throw new FiscalLinkError('FISCAL_WEBHOOK_URL não está configurado (ex.: https://loja.seudominio.com.br/api/fiscal/webhook).', 'NO_WEBHOOK');
  return { ...target, webhookUrl };
}

async function run(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  const args = rest;
  if (!command) return usage();
  const store = storeTarget();
  try {
    const { target } = store;
    switch (command) {
      case 'status': {
        const fiscal = await loadFiscalConfig(target.db);
        const remote = await companyStatus(target);
        console.log(
          JSON.stringify(
            {
              loja: target.slug,
              cnpj: fiscal?.cnpj ?? null,
              ambiente: fiscal?.environment ?? null,
              ligada: fiscal?.enabled ?? false,
              vinculada: Boolean(fiscal?.companyId),
              pausa: fiscal?.pausedReason ?? null,
              emissor: remote,
              pendentes: await target.db.fiscalEmission.count({ where: { state: { in: ['pending', 'parked'] } } }),
            },
            null,
            2,
          ),
        );
        return 0;
      }
      case 'link': {
        const result = await linkFiscalCompany(withWebhook(target), new Date());
        console.log(`${target.slug}: ${result.created ? 'empresa criada' : 'empresa atualizada'} no emissor (${result.companyId}); avisos em ${result.webhookUrl}.`);
        return 0;
      }
      case 'certificate': {
        const [file] = args;
        if (!file) return usage();
        const password = await secretFrom('FISCAL_CERT_PASSWORD');
        if (!password) throw new FiscalLinkError('Informe a senha do certificado em FISCAL_CERT_PASSWORD ou pela entrada padrão.', 'NO_PASSWORD');
        const result = await sendCertificate(target, await readFile(file), password);
        console.log(`${target.slug}: certificado de ${result.titular} aceito, válido até ${result.validoAte}.`);
        return 0;
      }
      case 'csc': {
        const [id] = args;
        if (!id || !/^\d{1,6}$/.test(id)) return usage();
        const token = await secretFrom('FISCAL_CSC_TOKEN');
        if (!token) throw new FiscalLinkError('Informe o token do CSC em FISCAL_CSC_TOKEN ou pela entrada padrão.', 'NO_TOKEN');
        await sendCsc(target, { id, token });
        console.log(`${target.slug}: CSC ${id} gravado no emissor.`);
        return 0;
      }
      case 'environment': {
        const [environment] = args;
        if (environment !== 'homologacao' && environment !== 'producao') return usage();
        const result = await changeEnvironment(withWebhook(target), environment, new Date());
        console.log(`${target.slug}: agora em ${environment} (${result.companyId}). Ligue a emissão na loja quando estiver tudo conferido.`);
        return 0;
      }
      default:
        return usage();
    }
  } finally {
    await store.close();
  }
}

function usage(): number {
  console.error(USAGE);
  return 2;
}

run()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(error instanceof FiscalLinkError ? error.message : error);
    process.exit(1);
  });
