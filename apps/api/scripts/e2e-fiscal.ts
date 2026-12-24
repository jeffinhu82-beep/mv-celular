import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import type { Db } from '../src/db.ts';
import { linkFiscalCompany, sendCertificate, sendCsc } from '../src/fiscal/link.ts';
import { SINGLE_STORE_SLUG } from '../src/fiscal/secrets.ts';
import { INTEGRATOR_TOKEN, startFakeMotor } from '../test/fake-motor.ts';

const FICTITIOUS_PAF = {
  PAF_NOME: 'ERP ENSAIO E2E',
  PAF_VERSAO: '0.0.1-e2e',
  PAF_DATA_VERSAO: '2026-12-20',
  PAF_DESENVOLVEDORA_CNPJ: '99887766000105',
  PAF_DESENVOLVEDORA_RAZAO_SOCIAL: 'DESENVOLVEDORA FICTICIA DE TESTE LTDA',
  PAF_DESENVOLVEDORA_ENDERECO: 'Rua Ficticia, 100, Florianopolis/SC',
  PAF_DESENVOLVEDORA_TELEFONE: '4830000000',
  PAF_DESENVOLVEDORA_RESPONSAVEL: 'Responsavel Ficticio',
  PAF_ARQUITETURA_BANCO: 'nuvem',
  PAF_ARQUITETURA_SISTEMA: 'nuvem',
  PAF_PROVEDOR_NUVEM: 'PROVEDOR FICTICIO',
};

const FICTITIOUS_ISSUER = {
  environment: 'homologacao',
  cnpj: '11.222.333/0001-81',
  razaoSocial: 'LOJA FICTICIA DE TESTE LTDA',
  nomeFantasia: 'Loja Ficticia',
  inscricaoEstadual: '123.456.789',
  regime: 'simples_nacional',
  logradouro: 'Rua das Flores',
  numero: '100',
  bairro: 'Centro',
  codigoMunicipio: '4205407',
  municipio: 'Florianopolis',
  uf: 'SC',
  cep: '88010-000',
  telefone: '48999990000',
  nfceSeries: 1,
  nfeSeries: 2,
  pisCofinsCst: '49',
};

export async function linkFakeMotor(db: Db, adminPassword: string) {
  const motor = await startFakeMotor();
  const port = process.env.API_PORT ?? '3391';
  Object.assign(process.env, { FISCAL_MOTOR_URL: motor.url, FISCAL_INTEGRATOR_TOKEN: INTEGRATOR_TOKEN, FISCAL_WEBHOOK_URL: `http://127.0.0.1:${port}/api/fiscal/webhook`, ...FICTITIOUS_PAF });
  const config = loadConfig();
  const { app } = await buildApp({ config, db });
  try {
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { login: 'admin', password: adminPassword } });
    if (login.statusCode !== 200) throw new Error(`login do E2E falhou: ${login.body}`);
    const raw = login.headers['set-cookie'];
    const cookie = (Array.isArray(raw) ? raw[0]! : String(raw)).split(';')[0]!;
    const saved = await app.inject({ method: 'PUT', url: '/api/fiscal/settings', headers: { cookie }, payload: FICTITIOUS_ISSUER });
    if (saved.statusCode !== 200) throw new Error(`dados fiscais do E2E recusados: ${saved.body}`);
  } finally {
    await app.close();
  }
  const target = { db, secretKey: config.secretEncryptionKey, slug: SINGLE_STORE_SLUG, platform: config.fiscal! };
  await linkFiscalCompany({ ...target, webhookUrl: process.env.FISCAL_WEBHOOK_URL! }, new Date());
  await sendCertificate(target, Buffer.from('pfx-ficticio'), 'senha-ficticia');
  await sendCsc(target, { id: '1', token: '0123456789ABCDEF0123' });
  return motor;
}
