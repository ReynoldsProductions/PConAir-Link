# TLS reverse proxy for the console: the official nginx image plus openssl, used only to create a
# self-signed certificate on first start when none is supplied (docs/SECURITY.md, "HTTPS").
FROM nginx:1.31.10-alpine

RUN apk add --no-cache openssl

COPY nginx.conf.template /etc/nginx/templates/default.conf.template
COPY 15-selfsigned.sh /docker-entrypoint.d/15-selfsigned.sh
RUN chmod +x /docker-entrypoint.d/15-selfsigned.sh

EXPOSE 8443
