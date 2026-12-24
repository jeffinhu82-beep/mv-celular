#!/bin/sh
set -eu

RAIZ=$(cd "$(dirname "$0")/.." && pwd)
MOTOR_DIR=${MOTOR_FISCAL_DIR:-$RAIZ/../motor-fiscal}
PROJETO=${FISCAL_REAL_PROJETO:-motor-fiscal-erp-$(date +%Y%m%d%H%M%S)}
PORTA_API=${FISCAL_REAL_PORTA_API:-3720}
PORTA_SIMULADOR=${FISCAL_REAL_PORTA_SIMULADOR:-$((PORTA_API + 1))}
TOKEN_ADMIN=${FISCAL_REAL_ADMIN_TOKEN:-somente-desenvolvimento-local-token-admin}
SENHA_CERTIFICADO=${FISCAL_REAL_CERT_PASSWORD:-senha-de-teste}

case "$PROJETO" in
  motor-fiscal | loja | loja-*)
    echo "Recusado: o projeto $PROJETO é de uso diário ou de produção. Use um nome de ensaio." >&2
    exit 1
    ;;
esac

if [ ! -f "$MOTOR_DIR/compose.integracao.yaml" ]; then
  echo "Não achei o motor em $MOTOR_DIR. Aponte MOTOR_FISCAL_DIR para a pasta do motor-fiscal." >&2
  exit 1
fi

if [ -n "$(docker compose -p "$PROJETO" ps -aq 2>/dev/null)" ] && [ "${FISCAL_REAL_REUSAR:-}" != "sim" ]; then
  echo "O projeto $PROJETO já existe e o motor dele já tem a empresa do ensaio. Use outro FISCAL_REAL_PROJETO." >&2
  exit 1
fi

for porta in "$PORTA_API" "$PORTA_SIMULADOR"; do
  if nc -z 127.0.0.1 "$porta" 2>/dev/null; then
    echo "A porta $porta já está em uso. Escolha outra com FISCAL_REAL_PORTA_API." >&2
    exit 1
  fi
done

TEMPORARIO=$(mktemp -d)
CERTIFICADOS=$TEMPORARIO/certificados
EVIDENCIA=${FISCAL_REAL_EVIDENCE:-$TEMPORARIO/evidencias-fiscal-real.json}
mkdir -p "$CERTIFICADOS"

echo "Subindo o motor de ensaio $PROJETO (API 127.0.0.1:$PORTA_API, simulador 127.0.0.1:$PORTA_SIMULADOR)"
(cd "$MOTOR_DIR" && MOTOR_API_PORTA_LOCAL=$PORTA_API MOTOR_SIMULADOR_PORTA_LOCAL=$PORTA_SIMULADOR docker compose -p "$PROJETO" -f compose.yaml -f compose.integracao.yaml up -d --build --wait)

CONTEINER=$(cd "$MOTOR_DIR" && docker compose -p "$PROJETO" -f compose.yaml -f compose.integracao.yaml ps -q motor-dfe)
docker cp "$CONTEINER:/certs/emitente-11222333000181.pfx" "$CERTIFICADOS/"

set +e
(cd "$RAIZ/apps/api" && \
  FISCAL_REAL_MOTOR_URL=http://127.0.0.1:$PORTA_API \
  FISCAL_REAL_ADMIN_TOKEN=$TOKEN_ADMIN \
  FISCAL_REAL_SIMULATOR_URL=http://127.0.0.1:$PORTA_SIMULADOR \
  FISCAL_REAL_CERT_DIR=$CERTIFICADOS \
  FISCAL_REAL_CERT_PASSWORD=$SENHA_CERTIFICADO \
  FISCAL_REAL_EVIDENCE=$EVIDENCIA \
  pnpm test test/fiscal-real.test.ts)
RESULTADO=$?
set -e

rm -rf "$CERTIFICADOS"
echo
echo "Evidências: $EVIDENCIA"
echo "O motor de ensaio continua no ar. Para parar: (cd $MOTOR_DIR && docker compose -p $PROJETO -f compose.yaml -f compose.integracao.yaml stop)"
echo "Para apagar de vez, com os volumes dele: (cd $MOTOR_DIR && docker compose -p $PROJETO -f compose.yaml -f compose.integracao.yaml down -v)"
exit $RESULTADO
