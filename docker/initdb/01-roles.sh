#!/bin/sh
# Executado UMA vez, na criacao do volume do Postgres.
#
# CAMADA 2 (autorizacao): separa tres identidades no banco.
#   postgres          -> superuser, so administracao manual
#   conciliador_owner -> dono do schema, usado APENAS por migration (precisa de DDL)
#   conciliador_app   -> runtime da aplicacao, so DML, sem DDL, sem CREATE
#
# Se a app rodasse como owner, uma SQL injection bem-sucedida poderia executar
# DROP TABLE. Com o role de runtime separado, o pior caso fica contido em DML.
set -eu

# Com --auth-local=scram-sha-256 o psql abaixo passa a exigir senha mesmo pelo
# socket local. A senha ja esta no ambiente do container.
export PGPASSWORD="$POSTGRES_PASSWORD"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$APP_DB_NAME" <<-SQL
    -- Roles. Senhas vem do ambiente, nunca literais neste arquivo.
    CREATE ROLE "$APP_OWNER_USER"   LOGIN PASSWORD '$APP_OWNER_PASSWORD';
    CREATE ROLE "$APP_RUNTIME_USER" LOGIN PASSWORD '$APP_RUNTIME_PASSWORD';

    -- Ninguem cria objeto no schema public por padrao (default do PG < 15).
    REVOKE ALL ON SCHEMA public FROM PUBLIC;
    REVOKE ALL ON DATABASE "$APP_DB_NAME" FROM PUBLIC;

    -- Owner: dono do schema, faz DDL das migrations.
    ALTER SCHEMA public OWNER TO "$APP_OWNER_USER";
    GRANT CONNECT ON DATABASE "$APP_DB_NAME" TO "$APP_OWNER_USER";
    GRANT ALL ON SCHEMA public TO "$APP_OWNER_USER";

    -- Runtime: conecta e enxerga o schema, mas nao pode criar nada nele.
    GRANT CONNECT ON DATABASE "$APP_DB_NAME" TO "$APP_RUNTIME_USER";
    GRANT USAGE ON SCHEMA public TO "$APP_RUNTIME_USER";

    -- Tabelas ainda nao existem (as migrations vao cria-las). Default privileges
    -- garantem que todo objeto FUTURO criado pelo owner ja nasca acessivel ao runtime.
    ALTER DEFAULT PRIVILEGES FOR ROLE "$APP_OWNER_USER" IN SCHEMA public
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "$APP_RUNTIME_USER";
    ALTER DEFAULT PRIVILEGES FOR ROLE "$APP_OWNER_USER" IN SCHEMA public
        GRANT USAGE, SELECT ON SEQUENCES TO "$APP_RUNTIME_USER";
SQL

# `prisma migrate dev` precisa de um shadow database para calcular o diff.
# O caminho padrao seria dar CREATEDB ao owner - o que deixaria o role de
# migration criar banco a vontade. Em vez disso, criamos UM banco de shadow
# dedicado, ja pertencente ao owner. Privilegio minimo preservado.
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<-SQL
    CREATE DATABASE "$APP_SHADOW_DB" OWNER "$APP_OWNER_USER";
    REVOKE ALL ON DATABASE "$APP_SHADOW_DB" FROM PUBLIC;
SQL

echo "[initdb] roles $APP_OWNER_USER (DDL) e $APP_RUNTIME_USER (DML) criados"
echo "[initdb] shadow database $APP_SHADOW_DB criado (owner: $APP_OWNER_USER)"
