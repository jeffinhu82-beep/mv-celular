import { PAF_ARCHITECTURES, type PafArchitecture } from '@loja/shared';

export interface PafPlatformConfig {
  name: string;
  version: string;
  versionDate: string;
  developer: {
    cnpj: string;
    name: string;
    stateRegistration: string | null;
    cityRegistration: string | null;
    address: string | null;
    phone: string | null;
    technician: string | null;
  };
  databaseArchitecture: PafArchitecture;
  systemArchitecture: PafArchitecture;
  cloudProvider: string | null;
}

export interface FiscalPlatformConfig {
  motorUrl: string;
  integratorToken: string | null;
  webhookUrlTemplate: string | null;
  productionAllowed: boolean;
  timeoutMs: number;
  paf: PafPlatformConfig | null;
  davAutoEmission: boolean;
}

function architecture(env: Record<string, string | undefined>, name: string): PafArchitecture {
  const value = env[name]?.trim() ?? '';
  if (!(PAF_ARCHITECTURES as readonly string[]).includes(value)) throw new Error(`${name} precisa ser ${PAF_ARCHITECTURES.join(', ')}`);
  return value as PafArchitecture;
}

export function loadPaf(env: Record<string, string | undefined>): PafPlatformConfig | null {
  const text = (name: string) => env[name]?.trim() || null;
  const name = text('PAF_NOME');
  const version = text('PAF_VERSAO');
  const developerCnpj = text('PAF_DESENVOLVEDORA_CNPJ');
  const developerName = text('PAF_DESENVOLVEDORA_RAZAO_SOCIAL');
  if (!name && !version && !developerCnpj && !developerName) return null;
  if (!name || !version || !developerCnpj || !developerName) throw new Error('PAF_NOME, PAF_VERSAO, PAF_DESENVOLVEDORA_CNPJ e PAF_DESENVOLVEDORA_RAZAO_SOCIAL vão juntos');
  const versionDate = text('PAF_DATA_VERSAO');
  if (!versionDate || !/^\d{4}-\d{2}-\d{2}$/.test(versionDate)) throw new Error('PAF_DATA_VERSAO (data da última atualização da versão) precisa ser AAAA-MM-DD');
  const databaseArchitecture = architecture(env, 'PAF_ARQUITETURA_BANCO');
  const systemArchitecture = architecture(env, 'PAF_ARQUITETURA_SISTEMA');
  const cloudProvider = text('PAF_PROVEDOR_NUVEM');
  if ((databaseArchitecture === 'nuvem' || systemArchitecture === 'nuvem') && !cloudProvider) throw new Error('Com arquitetura em nuvem, informe PAF_PROVEDOR_NUVEM');
  return {
    name,
    version,
    versionDate,
    developer: {
      cnpj: developerCnpj,
      name: developerName,
      stateRegistration: text('PAF_DESENVOLVEDORA_IE'),
      cityRegistration: text('PAF_DESENVOLVEDORA_IM'),
      address: text('PAF_DESENVOLVEDORA_ENDERECO'),
      phone: text('PAF_DESENVOLVEDORA_TELEFONE'),
      technician: text('PAF_DESENVOLVEDORA_RESPONSAVEL'),
    },
    databaseArchitecture,
    systemArchitecture,
    cloudProvider,
  };
}

export function loadFiscal(env: Record<string, string | undefined>): FiscalPlatformConfig | null {
  const motorUrl = env.FISCAL_MOTOR_URL?.trim().replace(/\/+$/, '');
  if (!motorUrl) return null;
  return {
    motorUrl,
    integratorToken: env.FISCAL_INTEGRATOR_TOKEN?.trim() || null,
    webhookUrlTemplate: env.FISCAL_WEBHOOK_URL?.trim() || null,
    productionAllowed: env.FISCAL_PRODUCTION_ALLOWED === 'true',
    timeoutMs: Number(env.FISCAL_MOTOR_TIMEOUT_MS) > 0 ? Number(env.FISCAL_MOTOR_TIMEOUT_MS) : 10_000,
    paf: loadPaf(env),
    davAutoEmission: env.FISCAL_DAV_AUTO_EMISSION === 'simulador',
  };
}

export interface AppConfig {
  databaseUrl: string;
  port: number;
  host: string;
  sessionTtlHours: number;
  cookieSecure: boolean;
  secretEncryptionKey: string;
  loginRateLimitPerMinute: number;
  maxFailedLogins: number;
  lockMinutes: number;
  webOrigin: string | null;
  clientIpHeader: string | null;
  logger: boolean;
  fiscal: FiscalPlatformConfig | null;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const env = process.env;
  const config: AppConfig = {
    databaseUrl: env.DATABASE_URL ?? '',
    port: Number(env.API_PORT ?? 3390),
    host: env.API_HOST ?? '127.0.0.1',
    sessionTtlHours: Number(env.SESSION_TTL_HOURS ?? 12),
    cookieSecure: env.COOKIE_SECURE === 'true',
    secretEncryptionKey: env.SECRET_ENCRYPTION_KEY ?? '',
    loginRateLimitPerMinute: Number(env.LOGIN_RATE_LIMIT ?? 20),
    maxFailedLogins: 5,
    lockMinutes: 15,
    webOrigin: env.WEB_ORIGIN ?? null,
    clientIpHeader: env.CLIENT_IP_HEADER?.trim().toLowerCase() || null,
    logger: env.NODE_ENV !== 'test',
    fiscal: loadFiscal(env),
    ...overrides,
  };
  if (!config.databaseUrl) throw new Error('DATABASE_URL não configurada');
  if (!/^[0-9a-f]{64}$/i.test(config.secretEncryptionKey)) {
    throw new Error('SECRET_ENCRYPTION_KEY precisa ter 64 caracteres hexadecimais (32 bytes)');
  }
  return config;
}
