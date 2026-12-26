# Builds the Jekyll site and serves it with Caddy. Used by the Railway
# "blog" service. GitHub Pages ignores this file.
FROM ruby:3.3-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential git pkg-config libssl-dev zlib1g-dev libyaml-dev libffi-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY Gemfile ./
RUN bundle install -j4
COPY . .
ENV LANG=C.UTF-8 JEKYLL_ENV=production
RUN bundle exec jekyll build -d /site
# current/<page>.jpg points at each page's latest link preview picture, so that
# the Caddyfile can answer for older names of it.
RUN cd /site/assets/images/previews && mkdir current && for f in *-????????.jpg; do ln -s "../$f" "current/${f%-*}.jpg"; done

FROM caddy:2-alpine
COPY Caddyfile /etc/caddy/Caddyfile
COPY --from=build /site /srv
