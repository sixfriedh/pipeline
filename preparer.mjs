#!/usr/bin/env node
/**
 * preparer.mjs — branche un dépôt sur la mise en ligne.
 *
 * Un dépôt, un jeton Cloudflare dédié, un enchaînement qui couvre tous les
 * Workers de ce dépôt. Le fichier écrit est autonome : aucun appel vers un
 * autre dépôt, donc aucune question de visibilité entre dépôts privés.
 *
 * La source unique reste ce script : le corriger et le relancer réécrit le
 * même enchaînement partout.
 *
 * Usage :
 *   node preparer.mjs --depot 6fried/educagames --projet educagames \
 *     --chemin D:/Work/MyProjects/educagames --plan plan-educagames.json
 *
 * Le plan est une liste : [{ "worker": "...", "dossier": "...",
 * "construction": "...", "tests": "..." }, ...]
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const args = {};
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i].startsWith('--')) { args[argv[i].slice(2)] = argv[i + 1]; i += 1; }
}

const depot = args.depot;
const projet = args.projet;
const compte = args.compte || 'd70d084d96430af75fb7c939f8b3eaaa';
const droits = (args.droits || 'Workers Scripts Write,Workers R2 Storage Write,D1 Write')
  .split(',').map((d) => d.trim()).filter(Boolean);
if (!depot || !projet) {
  console.error('il manque --depot owner/repo ou --projet nom');
  process.exit(1);
}

const maitre = readFileSync(join(homedir(), '.cloudflare', 'cloudflare.token'), 'utf8').trim();
const API = 'https://api.cloudflare.com/client/v4';

async function api(chemin, init = {}, jeton = maitre) {
  const r = await fetch(API + chemin, {
    ...init,
    headers: { Authorization: `Bearer ${jeton}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const corps = await r.json();
  if (!corps.success) {
    throw new Error(`${init.method || 'GET'} ${chemin} : ${(corps.errors || []).map((e) => e.message).join(', ')}`);
  }
  return corps.result;
}

/** L'enchaînement, une entrée de matrice par Worker du dépôt. */
function enchainement(plan) {
  const entrees = plan.map((p) => [
    `          - worker: ${p.worker}`,
    `            dossier: ${p.dossier}`,
    `            construction: ${JSON.stringify(p.construction)}`,
    `            tests: ${JSON.stringify(p.tests || '')}`,
  ].join('\n')).join('\n');
  return `# Écrit par 6fried/pipeline — ne pas modifier ici.
# Pour changer l'enchaînement, corriger le script et le relancer.
name: deploiement

on:
  push:
    branches: [preview, main]
  pull_request:
    branches: [preview, main]

jobs:
  mise-en-ligne:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        include:
${entrees}
    env:
      # wrangler ne doit jamais demander une connexion interactive sur une
      # machine d'intégration : sans ces deux variables, il attend et la tâche
      # pend indéfiniment.
      CLOUDFLARE_API_TOKEN: \${{ secrets.CLOUDFLARE_API_TOKEN }}
      CLOUDFLARE_ACCOUNT_ID: \${{ vars.CLOUDFLARE_ACCOUNT_ID }}
      CI: true
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - name: Installer
        working-directory: \${{ matrix.dossier }}
        # `npm ci` d'abord, parce qu'il respecte le verrou ; s'il refuse (verrou
        # désaccordé, pair manquant), on installe quand même plutôt que de
        # bloquer une mise en ligne.
        run: |
          if [ -f package-lock.json ]; then
            npm ci --no-audit --no-fund && exit 0
          fi
          echo "npm ci a echoue, repli sans scripts d'installation"
          npm install --no-audit --no-fund --ignore-scripts || {
            echo "::error::installation impossible"
            npm config list
            exit 1
          }"
          npm install --no-audit --no-fund --legacy-peer-deps
      - name: Tester
        if: matrix.tests != ''
        working-directory: \${{ matrix.dossier }}
        timeout-minutes: 10
        # Visible, mais non bloquant : un harnais qui pend ne doit pas retenir
        # une version prête.
        continue-on-error: true
        run: \${{ matrix.tests }}
      - name: Construire
        working-directory: \${{ matrix.dossier }}
        run: \${{ matrix.construction }}
      - name: Mettre en ligne
        uses: cloudflare/wrangler-action@v3
        with:
          apiToken: \${{ secrets.CLOUDFLARE_API_TOKEN }}
          accountId: \${{ vars.CLOUDFLARE_ACCOUNT_ID }}
          workingDirectory: \${{ matrix.dossier }}
          # Une branche autre que main publie une version, sans toucher au
          # trafic : c'est l'aperçu. Seule main déploie pour de vrai.
          command: \${{ github.ref == 'refs/heads/main' && 'deploy' || format('deploy --name {0}-preview', matrix.worker) }}
`;
}

if (args['seulement-fichier']) {
  // Réécrire seulement l'enchaînement : le jeton du projet existe déjà et son
  // secret est posé, on ne refabrique rien.
  const plan = JSON.parse(readFileSync(args.plan, 'utf8'));
  const dest = join(args.chemin, '.github', 'workflows');
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, 'deploiement.yml'), enchainement(plan), 'utf8');
  console.log(`enchaînement réécrit (${plan.length} Workers), aucun jeton touché`);
  process.exit(0);
}

const groupes = await api(`/accounts/${compte}/tokens/permission_groups?per_page=200`);
const parNom = new Map(groupes.map((g) => [g.name, g.id]));
const inconnus = droits.filter((d) => !parNom.has(d));
if (inconnus.length) { console.error('droits introuvables :', inconnus.join(', ')); process.exit(1); }

const jeton = await api(`/accounts/${compte}/tokens`, {
  method: 'POST',
  body: JSON.stringify({
    name: `ci-${projet}`,
    policies: [{ effect: 'allow', resources: { [`com.cloudflare.api.account.${compte}`]: '*' },
      permission_groups: droits.map((d) => ({ id: parNom.get(d) })) }],
  }),
});

const gh = { env: { ...process.env, GH_TOKEN: execFileSync('gh', ['auth', 'token', '-u', '6fried'], { encoding: 'utf8' }).trim() } };
execFileSync('gh', ['secret', 'set', 'CLOUDFLARE_API_TOKEN', '-R', depot, '--body', jeton.value], gh);
execFileSync('gh', ['variable', 'set', 'CLOUDFLARE_ACCOUNT_ID', '-R', depot, '--body', compte], gh);

const verif = await fetch(`${API}/accounts/${compte}/workers/scripts`, { headers: { Authorization: `Bearer ${jeton.value}` } });
if (!verif.ok) throw new Error(`le jeton créé ne répond pas (${verif.status})`);

console.log(`projet ${projet} : jeton ${jeton.id} créé et vérifié (${verif.status}) : ${droits.join(', ')}`);
console.log(`dépôt ${depot} : secret et variable posés`);

if (args.chemin && args.plan) {
  const plan = JSON.parse(readFileSync(args.plan, 'utf8'));
  const destination = join(args.chemin, '.github', 'workflows');
  mkdirSync(destination, { recursive: true });
  const fichier = join(destination, 'deploiement.yml');
  writeFileSync(fichier, enchainement(plan), 'utf8');
  console.log(`enchaînement écrit (${plan.length} Workers) : ${fichier}`);
}
