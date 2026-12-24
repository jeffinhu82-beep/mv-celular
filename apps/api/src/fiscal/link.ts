import type { FiscalSettingsInput } from '@loja/shared';
import type { FiscalPlatformConfig } from '../config.ts';
import type { Db } from '../db.ts';
import type { FiscalConfig } from '../generated/prisma/client.ts';
import { loadFiscalConfig } from './emission.ts';
import { MotorClient, motorMessage } from './motor.ts';
import { openFiscalSecret, sealFiscalSecret } from './secrets.ts';

export type FiscalIssuer = Omit<FiscalSettingsInput, 'environment' | 'cnpj' | 'nfceSeries' | 'nfeSeries' | 'pisCofinsCst'>;

export class FiscalLinkError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

export interface LinkTarget {
  db: Db;
  secretKey: string;
  slug: string;
  platform: FiscalPlatformConfig;
  webhookUrl: string;
}

export function webhookUrlFor(platform: FiscalPlatformConfig, slug: string): string | null {
  if (!platform.webhookUrlTemplate) return null;
  return platform.webhookUrlTemplate.replaceAll('{slug}', slug);
}

export function motorIssuer(issuer: FiscalIssuer): Record<string, unknown> {
  return {
    razaoSocial: issuer.razaoSocial,
    ...(issuer.nomeFantasia ? { nomeFantasia: issuer.nomeFantasia } : {}),
    inscricaoEstadual: issuer.inscricaoEstadual,
    regimeTributario: issuer.regime,
    endereco: {
      logradouro: issuer.logradouro,
      numero: issuer.numero,
      ...(issuer.complemento ? { complemento: issuer.complemento } : {}),
      bairro: issuer.bairro,
      codigoMunicipio: issuer.codigoMunicipio,
      municipio: issuer.municipio,
      uf: issuer.uf,
      cep: issuer.cep,
      ...(issuer.telefone ? { telefone: issuer.telefone } : {}),
    },
  };
}

function integrator(platform: FiscalPlatformConfig): MotorClient {
  if (!platform.integratorToken) throw new FiscalLinkError('FISCAL_INTEGRATOR_TOKEN não está configurado nesta instalação.', 'NO_INTEGRATOR');
  return new MotorClient(platform.motorUrl, platform.integratorToken, platform.timeoutMs);
}

function requireReady(config: FiscalConfig | null): asserts config is FiscalConfig & { cnpj: string } {
  if (!config?.cnpj || !config.issuer) throw new FiscalLinkError('Preencha e salve os dados fiscais da loja antes de vincular.', 'NOT_READY');
}

export interface LinkResult {
  companyId: string;
  created: boolean;
  webhookUrl: string;
}

export async function linkFiscalCompany(target: LinkTarget, now: Date): Promise<LinkResult> {
  const config = await loadFiscalConfig(target.db);
  requireReady(config);
  if (config.environment === 'producao' && !target.platform.productionAllowed) {
    throw new FiscalLinkError('Produção não está liberada nesta instalação (FISCAL_PRODUCTION_ALLOWED).', 'PRODUCTION_LOCKED');
  }
  const motor = integrator(target.platform);
  const emitente = motorIssuer(config.issuer as unknown as FiscalIssuer);
  let companyId = config.companyId;
  let created = false;
  if (!companyId) {
    const reply = await motor.json<{ empresa: { id: string }; chaveApi: string }>('POST', '/v1/admin/empresas', { cnpj: config.cnpj, emitente });
    if (reply.status === 409) {
      throw new FiscalLinkError('Já existe empresa com este CNPJ no emissor. Confira se a loja já foi vinculada por outra instalação antes de seguir.', 'COMPANY_EXISTS');
    }
    if (reply.status !== 201) throw new FiscalLinkError(`O emissor recusou o cadastro (${reply.status}): ${motorMessage(reply.body)}`, 'MOTOR_REFUSED');
    companyId = reply.body.empresa.id;
    created = true;
    await target.db.fiscalConfig.update({
      where: { id: config.id },
      data: { companyId, apiKeyEnc: sealFiscalSecret(reply.body.chaveApi, target.secretKey, target.slug, companyId, 'apiKey'), webhookSecretEnc: null },
    });
  } else {
    const reply = await motor.json('PUT', `/v1/admin/empresas/${companyId}/emitente`, { emitente });
    if (reply.status !== 200) throw new FiscalLinkError(`O emissor recusou o emitente (${reply.status}): ${motorMessage(reply.body)}`, 'MOTOR_REFUSED');
  }
  const configured = await motor.json('PUT', `/v1/admin/empresas/${companyId}/configuracao`, {
    ambiente: config.environment,
    serie: config.nfeSeries ?? 1,
    nfce: { serie: config.nfceSeries },
  });
  if (configured.status !== 200) throw new FiscalLinkError(`O emissor recusou a configuração (${configured.status}): ${motorMessage(configured.body)}`, 'MOTOR_REFUSED');
  const hook = await motor.json<{ url: string; segredo: string }>('PUT', `/v1/admin/empresas/${companyId}/webhook`, { url: target.webhookUrl });
  if (hook.status !== 200) throw new FiscalLinkError(`O emissor recusou o endereço de avisos (${hook.status}): ${motorMessage(hook.body)}`, 'MOTOR_REFUSED');
  await target.db.fiscalConfig.update({
    where: { id: config.id },
    data: { webhookSecretEnc: sealFiscalSecret(hook.body.segredo, target.secretKey, target.slug, companyId, 'webhookSecret'), linkedAt: now },
  });
  return { companyId, created, webhookUrl: hook.body.url };
}

export async function sendCertificate(target: Omit<LinkTarget, 'webhookUrl'>, pfx: Buffer, password: string): Promise<{ titular: string; validoAte: string }> {
  const config = await loadFiscalConfig(target.db);
  if (!config?.companyId) throw new FiscalLinkError('Vincule a loja ao emissor antes de enviar o certificado.', 'NOT_LINKED');
  const reply = await integrator(target.platform).json<{ titular: string; validoAte: string }>('PUT', `/v1/admin/empresas/${config.companyId}/certificado`, {
    pfxBase64: pfx.toString('base64'),
    senha: password,
  });
  if (reply.status !== 200) throw new FiscalLinkError(`O emissor recusou o certificado (${reply.status}): ${motorMessage(reply.body)}`, 'MOTOR_REFUSED');
  return { titular: reply.body.titular, validoAte: reply.body.validoAte };
}

export async function sendCsc(target: Omit<LinkTarget, 'webhookUrl'>, csc: { id: string; token: string }): Promise<void> {
  const config = await loadFiscalConfig(target.db);
  if (!config?.companyId) throw new FiscalLinkError('Vincule a loja ao emissor antes de enviar o CSC.', 'NOT_LINKED');
  const reply = await integrator(target.platform).json('PUT', `/v1/admin/empresas/${config.companyId}/configuracao`, {
    ambiente: config.environment,
    serie: config.nfeSeries ?? 1,
    nfce: { serie: config.nfceSeries },
    csc,
  });
  if (reply.status !== 200) throw new FiscalLinkError(`O emissor recusou o CSC (${reply.status}): ${motorMessage(reply.body)}`, 'MOTOR_REFUSED');
}

export interface MotorCompanyStatus {
  reachable: boolean;
  environment: string | null;
  hasCertificate: boolean;
  certificateValidUntil: string | null;
  hasCsc: boolean;
  keyWorks: boolean;
}

export async function companyStatus(target: Omit<LinkTarget, 'webhookUrl'>): Promise<MotorCompanyStatus | null> {
  const config = await loadFiscalConfig(target.db);
  if (!config?.companyId) return null;
  const status: MotorCompanyStatus = { reachable: false, environment: null, hasCertificate: false, certificateValidUntil: null, hasCsc: false, keyWorks: false };
  try {
    if (target.platform.integratorToken) {
      const reply = await integrator(target.platform).json<{
        configuracao: { ambiente: string | null; temCsc: boolean };
        certificado: { validoAte: string } | null;
      }>('GET', `/v1/admin/empresas/${config.companyId}`);
      if (reply.status === 200) {
        status.reachable = true;
        status.environment = reply.body.configuracao.ambiente;
        status.hasCsc = reply.body.configuracao.temCsc;
        status.hasCertificate = reply.body.certificado !== null;
        status.certificateValidUntil = reply.body.certificado?.validoAte ?? null;
      }
    }
    const key = config.apiKeyEnc ? openFiscalSecret(config.apiKeyEnc, target.secretKey, target.slug, config.companyId, 'apiKey') : null;
    if (key) {
      const probe = await new MotorClient(target.platform.motorUrl, key, target.platform.timeoutMs).json('GET', '/v1/notas?limite=1');
      status.keyWorks = probe.status === 200;
      status.reachable = status.reachable || probe.status < 500;
    }
  } catch {
    return status;
  }
  return status;
}

export async function changeEnvironment(target: LinkTarget, environment: 'homologacao' | 'producao', now: Date): Promise<LinkResult> {
  const config = await loadFiscalConfig(target.db);
  requireReady(config);
  if (config.environment === environment) throw new FiscalLinkError(`A loja já está em ${environment}.`, 'SAME_ENVIRONMENT');
  if (config.enabled) throw new FiscalLinkError('Desligue a emissão na loja antes de trocar o ambiente.', 'ENABLED');
  const open = await target.db.fiscalEmission.count({ where: { state: { in: ['pending', 'parked'] } } });
  if (open > 0) throw new FiscalLinkError(`Há ${open} nota(s) aguardando envio no ambiente atual. Resolva antes de trocar.`, 'OPEN_EMISSIONS');
  if (environment === 'producao' && !target.platform.productionAllowed) {
    throw new FiscalLinkError('Produção não está liberada nesta instalação (FISCAL_PRODUCTION_ALLOWED).', 'PRODUCTION_LOCKED');
  }
  await target.db.fiscalConfig.update({ where: { id: config.id }, data: { environment } });
  return linkFiscalCompany(target, now);
}
