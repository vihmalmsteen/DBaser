# PgBouncer antigo de propósito: o Alpine 3.22 traz o 1.24. O 1.26 passou a isolar alguns parâmetros (default_transaction_read_only e,
# no PostgreSQL 18, search_path) e esconderia o que test/pooler.ts confere.
FROM alpine:3.22
RUN apk add --no-cache pgbouncer
COPY pgbouncer.ini userlist.txt /etc/pgbouncer/
RUN chmod 644 /etc/pgbouncer/pgbouncer.ini /etc/pgbouncer/userlist.txt
USER nobody
ENTRYPOINT ["pgbouncer", "/etc/pgbouncer/pgbouncer.ini"]
