# Colocar no ar (VPS + Cloudflare)

O desenho: um VPS no Brasil roda a loja com Docker Compose, gerenciada pelo Dokploy desde 2026-12-04. A internet chega ao servidor só pela Cloudflare, através de um túnel que sai do próprio servidor (o container `cloudflared` do compose). O VPS não tem nenhuma porta aberta além do SSH.

```
cliente ──HTTPS──> Cloudflare ──túnel──> cloudflared ──> web (nginx) ──> api ──> postgres
```

Contas e pagamentos são feitos por você ou pelo cliente. Nenhuma senha ou chave vai para o repositório.

## Como está hoje: Dokploy

O Dokploy roda no mesmo VPS e cuida da loja como um app Compose:

- Projeto "MV Celular", app "Loja": branch `sistema-novo`, arquivo `docker-compose.prod.yml`, variáveis na aba Environment. O deploy é só manual, pelo botão Deploy do app (sem webhook).
- O Dokploy dá ao projeto Compose o nome `mvcelular-loja-…`, então os containers e volumes são `mvcelular-loja-…-postgres-1`, `mvcelular-loja-…_pgdata`, `mvcelular-loja-…_uploads` e assim por diante. Os volumes `loja_pgdata` e `loja_uploads` são do caminho antigo e ficam no servidor até alguém decidir apagá-los.
- O painel só abre por túnel SSH. Do seu Mac, rode `ssh -N -L 3000:127.0.0.1:3000 deploy@IP_DO_VPS` e abra http://localhost:3000. O Docker publica as portas 80, 443 e 3000 do Dokploy, mas um bloco `DOCKER-USER` em `/etc/ufw/after.rules` descarta tudo que chega pela interface pública com destino a containers.
- **Não rode os scripts `prod-*.sh` neste servidor.** Eles sobem o projeto `loja` antigo com o mesmo token de túnel, e os dois atenderiam o site ao mesmo tempo.

### Backups

Os backups são configurados no Dokploy e vão cifrados para um bucket privado do Backblaze B2, cadastrado em Settings → S3 Destinations como "Backblaze B2":

| O quê | Onde se configura | Horário (Brasília) | Guarda | Pasta no bucket |
| --- | --- | --- | --- | --- |
| Banco da loja | app Loja → Backups | 03:00 | os 30 últimos | `mv-celular/db/` |
| Fotos e logo (volume `uploads`) | app Loja → Volume Backups | 03:15 | os 14 últimos | `mv-celular/uploads/` |
| O próprio Dokploy: o banco dele, com projetos, apps e as variáveis de todos eles, e a pasta `/etc/dokploy` | Settings → Web Server → Backups | 03:30 | os 14 últimos | `dokploy/` |

O Dokploy agenda em UTC: no painel aparecem `0 6`, `15 6` e `30 6 * * *`. A cada backup novo, os que passam do limite são apagados do bucket.

A destination tem "Encrypt backups" ligado. Tudo passa pelo rclone crypt: o nome do arquivo continua legível e ganha `.bin` no fim. A chave fica no Dokploy e no gerenciador de senhas. Se o servidor morrer, só a cópia do gerenciador abre os backups. Como o backup do Dokploy leva as variáveis de todos os apps, essa chave protege todos os segredos do servidor.

O Dokploy ainda não avisa quando um backup falha. Confira o bucket de vez em quando, ou configure um aviso em Settings → Notifications.

### Testar a restauração

O servidor tem o `~/dokploy/teste-restauracao.sh`, que faz o seguinte:

1. Baixa o backup mais recente do banco.
2. Pede a chave. Cole a do gerenciador de senhas; ela não aparece na tela.
3. Abre o arquivo.
4. Restaura num Postgres descartável e sem rede.
5. Compara a quantidade de registros de cada tabela com a produção.

O script não mexe na loja e apaga tudo no fim. Rode do seu Mac (o `-t` é o que esconde a chave enquanto você digita):

```sh
ssh -t deploy@IP_DO_VPS 'dokploy/teste-restauracao.sh'
```

Ele baixa o arquivo pela API do Dokploy, com a chave guardada em `~/dokploy/api-key`. Essa chave vence a cada 30 dias. Quando vencer, gere outra no perfil do usuário no painel e grave por cima desse arquivo.

Não use o "Restore" do painel para testar: no app Compose, ele roda `pg_restore --clean` direto no banco da loja.

### Voltar um backup à mão

Este é o caminho quando não há mais Dokploy nem servidor. Precisa do rclone (`brew install rclone` no Mac), do Docker e da chave.

1. No site do Backblaze (Buckets → Browse Files), baixe o arquivo para uma pasta vazia e entre nela.
2. Abra o arquivo. O `read` espera você colar a chave e apertar Enter. Em `ARQUIVO` vai o nome sem o `.bin`:

   ```sh
   read -rs CHAVE && export RCLONE_CRYPT_PASSWORD=$(printf %s "$CHAVE" | rclone obscure -) && unset CHAVE
   rclone cat --crypt-remote=. --crypt-filename-encryption=off :crypt:ARQUIVO > ARQUIVO
   ```

   O erro `failed to authenticate decrypted block` quer dizer que a chave está errada.
3. Banco (`….sql.gz`): apesar do nome, é um `pg_dump -Fc` comprimido. Volta com `pg_restore`, não com `psql`. Pare a API antes e suba de novo depois:

   ```sh
   gunzip -c ARQUIVO > banco.dump
   docker exec -i CONTAINER_DO_POSTGRES sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" -O --no-acl --clean --if-exists' < banco.dump
   ```

4. Fotos (`….tar`): o tar guarda o conteúdo do volume, sem a pasta de cima:

   ```sh
   docker run --rm -v VOLUME_DE_UPLOADS:/volume_data -v "$PWD":/b:ro ubuntu tar -C /volume_data -xf /b/ARQUIVO
   ```

5. Dokploy (`webserver-backup-….zip`): o zip tem `database.sql`, um `pg_dump -Fc` do banco do Dokploy com as variáveis de todos os apps, e `filesystem/`, a cópia de `/etc/dokploy`. Num Dokploy novo, use "Restore Backup" na tela de backups do Web Server.

### Atualizar a loja

1. Dê `git push` no branch `sistema-novo`.
2. No painel, rode o backup do banco na mão: app Loja → Backups, botão de executar. O Dokploy não faz backup antes do deploy, como o `prod-deploy.sh` fazia.
3. Clique em Deploy no app Loja. As migrations rodam sozinhas quando a API sobe.

Faça fora do horário da loja: a troca leva alguns segundos.

### Servidor novo com o Dokploy

1. Faça os passos 2 e 3 deste guia no servidor novo e instale o Dokploy. Recoloque o bloco `DOCKER-USER` em `/etc/ufw/after.rules` antes de abrir o painel pelo túnel SSH.
2. Cadastre o bucket em Settings → S3 Destinations, com a mesma chave de cifra do gerenciador de senhas.
3. Restaure o backup do Dokploy ("Restore Backup" na tela de backups do Web Server). Ele traz de volta projetos, apps e variáveis.
4. No app Loja, confira a aba Environment. `ADMIN_EMAIL` e `ADMIN_PASSWORD` têm que estar vazios, porque com o e-mail preenchido e sem senha a API não sobe num banco vazio. Depois clique em Deploy.
5. Devolva o banco e as fotos. Aqui o "Restore" do painel serve, porque o banco novo não tem nada a perder. A receita manual acima também serve.
6. Desligue o servidor antigo, se ele ainda estiver de pé. Com o mesmo token, os dois atenderiam o site ao mesmo tempo.

O resto deste guia, dos passos 0 a 10, é o caminho sem painel que a loja usou até 2026-12-04: três scripts em `scripts/` fazem deploy, backup e restauração. Ele serve para montar um servidor do zero sem o Dokploy.

## 0. O que precisa existir

| Item | Onde | Custo |
| --- | --- | --- |
| Domínio (`.com.br`) | registro.br | cerca de R$ 40/ano |
| Cloudflare (DNS, túnel, proteção) | cloudflare.com, plano Free | R$ 0. O Zero Trust pode pedir um meio de pagamento mesmo no Free |
| VPS Ubuntu 24.04 em São Paulo | o provedor que vocês escolherem | 2 GB de RAM com swap dá conta. 4 GB se for pôr outros projetos |
| Repositório no GitHub (branch `sistema-novo` do `mv-celular`) | github.com | R$ 0 |
| Bucket para backup | Cloudflare R2 ou Backblaze B2 | R$ 0 até 10 GB nos dois. O R2 pode pedir cartão |
| Aviso de backup e de site fora do ar (opcional) | healthchecks.io e UptimeRobot | R$ 0 |

## 1. Domínio na Cloudflare

1. Compre o domínio no registro.br.
2. Na Cloudflare: Add a site → domínio → plano Free.
3. No registro.br, troque os servidores DNS pelos dois que a Cloudflare mostrar. A propagação leva de minutos a algumas horas.
4. Em SSL/TLS: modo **Full**. Em Edge Certificates: **Always Use HTTPS** ligado e **Minimum TLS 1.2**.

## 2. Firewall antes de tudo

No firewall do provedor (no painel dele, fora do servidor), libere **só a porta 22 (SSH)** de entrada. O túnel não precisa de nenhuma outra: ele sai do servidor para a Cloudflare.

## 3. Preparar o servidor

Do seu Mac, mande sua chave e entre:

```sh
ssh-copy-id root@IP_DO_VPS
ssh root@IP_DO_VPS
```

No servidor:

```sh
apt update && apt full-upgrade -y
apt install -y unattended-upgrades fail2ban ufw git rclone
dpkg-reconfigure -plow unattended-upgrades

adduser deploy
usermod -aG sudo deploy
mkdir -p /home/deploy/.ssh
cp /root/.ssh/authorized_keys /home/deploy/.ssh/
chown -R deploy:deploy /home/deploy/.ssh
chmod 700 /home/deploy/.ssh && chmod 600 /home/deploy/.ssh/authorized_keys

printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\n' > /etc/ssh/sshd_config.d/10-hardening.conf
systemctl restart ssh
```

Antes de fechar essa janela, abra outro terminal e confirme que `ssh deploy@IP_DO_VPS` entra. Se não entrar, desfaça pelo terminal que ainda está aberto.

Daqui em diante, tudo como `deploy`:

```sh
sudo fallocate -l 4G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab

sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw enable

curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker deploy
echo '{ "log-driver": "json-file", "log-opts": { "max-size": "10m", "max-file": "3" } }' | sudo tee /etc/docker/daemon.json
sudo systemctl restart docker
```

Saia e entre de novo no SSH para o grupo `docker` valer. Como nenhum container publica porta, o Docker não abre nada por baixo do `ufw`.

Do seu Mac, confira que só o SSH responde:

```sh
nc -zv -w 3 IP_DO_VPS 22 80 443 5432
```

Só a 22 pode dar `succeeded`.

## 4. Túnel da Cloudflare

1. Cloudflare → Zero Trust → Networks → **Connectors** (em telas antigas, Tunnels) → Create a tunnel → **Cloudflared** → nome `loja`.
2. Copie o token (o texto longo depois de `--token` no comando de instalação). **Não rode** o comando mostrado: o túnel roda dentro do compose.
3. No túnel → **Published application routes** (em telas antigas, Public Hostname) → Add: subdomínio `loja` (ou o domínio puro), tipo **HTTP**, URL `web:80`. A Cloudflare cria o DNS sozinha.

Se o Zero Trust exigir cartão e vocês não quiserem cadastrar, crie o túnel pela linha de comando, no servidor, como `deploy`. Troque `loja.dominio.com.br` pelo endereço escolhido:

```sh
mkdir -p ~/.cloudflared-admin
CF='docker run --rm -it --user 1000:1000 -e HOME=/cf -v /home/deploy/.cloudflared-admin:/cf cloudflare/cloudflared:latest'
$CF tunnel login
$CF tunnel create loja
$CF tunnel route dns loja loja.dominio.com.br
sed -i "s|^CLOUDFLARE_TUNNEL_TOKEN=.*|CLOUDFLARE_TUNNEL_TOKEN=$($CF tunnel token loja | tr -d '\r')|" ~/loja/.env
rm -rf ~/.cloudflared-admin
```

O `login` mostra um link: abra no navegador, entre na Cloudflare e escolha o domínio. O túnel manda tudo para `web:80` pelo `TUNNEL_URL` do compose. O `cert.pem` gerado pelo `login` administra os túneis e o DNS do domínio, por isso a pasta é apagada no fim. Para mexer no túnel depois, repita o `login`.

## 5. Código no servidor

O sistema novo mora no branch `sistema-novo` do repositório `mv-celular`. O `main` continua sendo o sistema antigo, publicado pelo GitHub Pages: não mande o sistema novo para o `main` antes da virada.

Enquanto o repositório for público, o servidor clona sem chave:

```sh
git clone -b sistema-novo https://github.com/jeffinhu82-beep/mv-celular.git ~/loja
cd ~/loja
```

Se um dia ele virar privado, troque por uma chave só para o servidor ler o repositório:

```sh
ssh-keygen -t ed25519 -f ~/.ssh/github_loja -N ''
cat ~/.ssh/github_loja.pub
```

No GitHub: repositório → Settings → Deploy keys → Add deploy key, cole a chave, **sem** marcar "Allow write access". Depois:

```sh
printf 'Host github.com\n  IdentityFile ~/.ssh/github_loja\n  IdentitiesOnly yes\n' >> ~/.ssh/config
cd ~/loja
git remote set-url origin git@github.com:jeffinhu82-beep/mv-celular.git
```

## 6. Variáveis

```sh
cp .env.prod.example .env
chmod 600 .env
sed -i "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(openssl rand -hex 24)/" .env
sed -i "s/^SECRET_ENCRYPTION_KEY=.*/SECRET_ENCRYPTION_KEY=$(openssl rand -hex 32)/" .env
nano .env
```

Preencha, sem aspas:

| Variável | Valor |
| --- | --- |
| `CLOUDFLARE_TUNNEL_TOKEN` | o token do passo 4 |
| `STORE_NAME` | `MV Celular` |
| `ADMIN_NAME` | nome do dono |
| `ADMIN_EMAIL` | e-mail do dono |
| `ADMIN_PASSWORD` | senha provisória com 8 caracteres ou mais |

`BACKUP_REMOTE` e `BACKUP_PING_URL` ficam para o passo 8; até lá, o deploy avisa que atualiza sem backup antes. `COMPOSE_FILE` já vem preenchido: ele faz o `docker compose` dessa pasta usar o compose de produção, então `docker compose logs -f api` funciona sem `-f`.

Guarde o `.env` inteiro num gerenciador de senhas (`cat .env`). O mais importante é a `SECRET_ENCRYPTION_KEY`: ela cifra as senhas de aparelho das OS, e um backup restaurado sem ela não abre esses campos.

## 7. Primeiro deploy

```sh
./scripts/prod-deploy.sh
docker compose logs api | grep "Loja criada"
```

O primeiro build leva alguns minutos. Depois:

1. Abra `https://loja.dominio.com.br`, entre com o e-mail e a senha provisória e troque a senha.
2. Tire a senha provisória do servidor:

   ```sh
   sed -i 's/^ADMIN_PASSWORD=.*/ADMIN_PASSWORD=/' .env
   docker compose up -d
   ```

3. Em Configurações → Loja, preencha CNPJ, endereço, WhatsApp, chave Pix e logo. Em Equipe, crie os usuários.

A API aplica as migrations e roda `prisma/bootstrap.ts` a cada início. O bootstrap só cria algo com o banco sem usuários e `ADMIN_EMAIL` definido. Não entram produtos de exemplo nem os usuários `.test` do seed.

## 8. Backup (antes de ter dado real)

1. Crie um bucket **privado** no R2 ou no B2 e uma chave de acesso restrita a ele. No B2, ligue "Default Encryption" no bucket (o R2 já cifra tudo).
2. Cadastre o bucket no rclone com o nome `backup`. Comece a linha com um espaço para a chave não ficar no histórico do terminal.

   R2 (o ID da conta aparece na página do R2):

   ```sh
    rclone config create backup s3 provider=Cloudflare access_key_id=CHAVE secret_access_key=SEGREDO endpoint=https://ID_DA_CONTA.r2.cloudflarestorage.com no_check_bucket=true
   ```

   B2:

   ```sh
    rclone config create backup b2 account=KEY_ID key=APPLICATION_KEY
   ```

3. No `.env`: `BACKUP_REMOTE=backup:NOME_DO_BUCKET`.
4. Rode um backup e confira o que chegou:

   ```sh
   ./scripts/prod-backup.sh
   rclone ls backup:NOME_DO_BUCKET
   ```

5. Agende para todo dia às 03:00 de São Paulo. Rode `crontab -e` e acrescente:

   ```
   0 6 * * * cd $HOME/loja && ./scripts/prod-backup.sh >> $HOME/backup.log 2>&1
   ```

   O `0 6` vale para servidor em UTC, o padrão. Se `date` mostrar `-03`, troque por `0 3`.

6. Opcional, mas recomendado: crie um check diário grátis no healthchecks.io e ponha a URL de ping em `BACKUP_PING_URL`. Se um dia o backup não rodar ou falhar, chega um e-mail.
7. **Teste a volta enquanto não há dado real.** Troque o nome da loja em Configurações e rode:

   ```sh
   ./scripts/prod-restore.sh latest
   ```

   Digite `RESTAURAR`. O nome antigo tem que voltar. Se voltou, o backup serve.

O que cada backup leva: o banco inteiro (`db/loja-AAAA-MM-DD_HHMMSS.dump`) e as fotos (`uploads/`). Dumps com mais de 30 dias são apagados, mas só depois de um backup novo chegar. Fotos nunca são apagadas do bucket.

O que a restauração faz, nesta ordem:
1. Baixa o dump e confere se ele abre.
2. Faz um backup do estado atual (`-pre-restore`).
3. Carrega o dump num banco separado, com o sistema ainda no ar.
4. Para a API por alguns segundos para trocar os bancos.
5. Devolve as fotos.

O banco de antes fica no servidor como `loja_previous` até a próxima restauração. Se algo falhar antes da troca, o banco atual não muda.

O `latest` pega o backup mais novo, menos os `-pre-restore`: assim, repetir uma restauração que falhou não traz de volta o estado que se queria desfazer. Para desfazer uma restauração, passe o nome do arquivo `-pre-restore`.

## 9. Avisos

- UptimeRobot ou Better Stack (grátis): monitore `https://loja.dominio.com.br/api/health` a cada 5 minutos, com alerta por e-mail ou Telegram.
- healthchecks.io: o passo 8.6.
- Na Cloudflare (opcional): Security → WAF → Rate limiting rule no caminho `/api/auth/login`, por exemplo 10 requisições em 10 s por IP. A API já limita sozinha, e essa regra corta o excesso antes de chegar ao servidor.

## 10. Rotina

Com o Dokploy, atualizar e montar um servidor novo seguem "Atualizar a loja" e "Servidor novo com o Dokploy", no topo. O que vem abaixo vale para o servidor sem painel.

- **Atualizar o sistema:** `git push` no branch `sistema-novo` e, do seu Mac:

  ```sh
  ssh deploy@IP_DO_VPS 'cd loja && ./scripts/prod-deploy.sh'
  ```

  O script faz, nesta ordem:
  1. Puxa o código.
  2. Faz um backup (`-pre-deploy`).
  3. Baixa as atualizações do Postgres 18 e do `cloudflared`.
  4. Reconstrói o que mudou e espera tudo ficar saudável. As migrations rodam sozinhas.
  5. Limpa as imagens velhas.

  Faça fora do horário da loja: a troca leva alguns segundos.
- **Uma vez por mês:**
  - `sudo apt update && sudo apt full-upgrade -y` (as correções de segurança já entram sozinhas);
  - `tail $HOME/backup.log`;
  - `df -h`.
- **Voltar um backup:** `./scripts/prod-restore.sh` lista os backups; `./scripts/prod-restore.sh <arquivo>` restaura um específico.

## Servidor novo (o VPS morreu ou vai trocar de provedor)

Isto é para o servidor sem painel. Com o Dokploy, siga "Servidor novo com o Dokploy", no topo: o `prod-restore.sh` procura os dumps do caminho antigo e não lê os backups cifrados do Dokploy.

1. Faça os passos 2, 3 e 5 no servidor novo.
2. No passo 6, use o `.env` guardado no gerenciador de senhas. A `SECRET_ENCRYPTION_KEY` e o token do túnel têm que ser os mesmos. Deixe `ADMIN_EMAIL` e `ADMIN_PASSWORD` vazios: os usuários vêm do backup. Com o e-mail preenchido e sem senha, a API não sobe num banco vazio.
3. Refaça o `rclone config create` do passo 8.
4. Rode:

   ```sh
   ./scripts/prod-deploy.sh
   ./scripts/prod-restore.sh latest
   ```

5. Refaça o `crontab -e` do passo 8.5. Sem ele, o servidor novo fica sem backup diário.
6. Desligue o servidor antigo, se ele ainda estiver de pé. Com o mesmo token, os dois atenderiam o site ao mesmo tempo.

## Outros projetos no mesmo VPS

Cada projeto fica na sua pasta (`~/outro-projeto`), com o seu compose, o seu `name:`, sem `ports` e com o seu próprio serviço `cloudflared` e o seu túnel. Nada é compartilhado entre projetos, então o `api` de um não enxerga o de outro. O limite passa a ser a memória do VPS.

## Problemas comuns

| Sintoma | Onde olhar |
| --- | --- |
| Erro 1033 da Cloudflare, site não abre | `docker compose logs cloudflared` (token errado ou túnel apagado) |
| 502 Bad Gateway | `docker compose logs api` (migration falhou, variável faltando) |
| `required variable ... is missing` | Variável vazia ou faltando no `.env` |
| Build morre com `Killed` ou código 137 | Falta memória: confira o swap com `free -h` |
| Backup falhou | `tail $HOME/backup.log`; `rclone lsf backup:NOME_DO_BUCKET/db` testa a chave |
| Disco cheio | `docker system df`; `docker builder prune` |
