#!/usr/bin/env node
/**
 * preparer.mjs — branche un projet sur la mise en ligne, sans dépendre d'un
 * autre dépôt.
 *
 * Dans l'ordre : lit le jeton maître Cloudflare, fabrique un jeton **propre au
 * projet**, le range dans les secrets du dépôt, pose l'identifiant de compte en
 * variable, vérifie que le jeton répond, puis écrit dans le projet un
 * enchaînement complet avec ses valeurs à lui.
 *
 * Le fichier écrit est autonome : aucun `uses:` vers un autre dépôt, donc
 * aucune question de visibilité entre dépôts privés. La source unique reste ce
 * script : le corriger et le relancer réécrit le même enchaînement partout.
 *
 * Usage :
 *   node preparer.mjs --depot 6fried/educagames --projet educagames \
 *     --chemin D:/Work/MyProjects/educagames --dossier api \
 *     --worker educagames-api --construction "npm ci" --tests "npm test"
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

/** L'enchaînement écrit dans le projet : complet, sans appel à un autre dépôt. */
function enchainement({ dossier, construction, tests }) {
  const etapeTests = tests
    ? `
  tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Installer
        working-directory: ${dossier}
        run: npm ci
      - name: Tester
        working-directory: ${dossier}
        run: ${tests}
`
    : '';
  const besoin = tests ? '\n    needs: tests' : '';
  return `# Écrit par 6fried/pipeline — ne pas modifier ici.
# Pour changer l'enchaînement, corriger le script et le relancer : il réécrit
# ce fichier avec les valeurs du projet.
name: deploiement

on:
  push:
    branches: [preview, main]
  pull_request:
    branches: [preview, main]

jobs:${etapeTests}
  deployer:${besoin}
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Construire
        working-directory: ${dossier}
        run: ${construction}
      - name: Mettre en ligne
        uses: cloudflare/wrangler-action@v3
        with:
          apiToken: \${{ secrets.CLOUDFLARE_API_TOKEN }}
          accountId: \${{ vars.CLOUDFLARE_ACCOUNT_ID }}
          workingDirectory: ${dossier}
          # Une branche autre que main publie une version, sans toucher au
          # trafic : c'est l'aperçu. Seule main déploie pour de vrai.
          command: \${{ github.ref == 'refs/heads/main' && 'deploy' || 'versions upload' }}
`;
}

const groupes = await api(`/accounts/${compte}/tokens/permission_groups?per_page=200`);
const parNom = new Map(groupes.map((g) => [g.name, g.id]));
const inconnus = droits.filter((d) => !parNom.has(d));
if (inconnus.length) {
  console.error('droits introuvables :', inconnus.join(', '));
  process.exit(1);
}

const jeton = await api(`/accounts/${compte}/tokens`, {
  method: 'POST',
  body: JSON.stringify({
    name: `ci-${projet}`,
    policies: [{
      effect: 'allow',
      resources: { [`com.cloudflare.api.account.${compte}`]: '*' },
      permission_groups: droits.map((d) => ({ id: parNom.get(d) })),
    }],
  }),
});

// La valeur ne s'affiche qu'une fois : elle va directement dans le secret du
// dépôt, par l'entrée standard, jamais dans un argument de commande.
const gh = { env: { ...process.env, GH_TOKEN: execFileSync('gh', ['auth', 'token', '-u', '6fried'], { encoding: 'utf8' }).trim() } };
execFileSync('gh', ['secret', 'set', 'CLOUDFLARE_API_TOKEN', '-R', depot], { ...gh, input: jeton.value });
execFileSync('gh', ['variable', 'set', 'CLOUDFLARE_ACCOUNT_ID', '-R', depot, '--body', compte], { ...gh });

const verif = await fetch(`${API}/accounts/${compte}/workers/scripts`, { headers: { Authorization: `Bearer ${jeton.value}` } });
if (!verif.ok) throw new Error(`le jeton créé ne répond pas (${verif.status})`);

console.log(`projet ${projet} : jeton ${jeton.id} créé (${droits.join(', ')})`);
console.log(`dépôt ${depot} : secret et variable posés`);

if (args.chemin && args.worker) {
  const destination = join(args.chemin, '.github', 'workflows');
  mkdirSync(destination, { recursive: true });
  const fichier = join(destination, 'deploiement.yml');
  writeFileSync(fichier, enchainement({
    dossier: args.dossier || '.',
    construction: args.construction || 'npm ci && npm run build',
    tests: args.tests || '',
  }), 'utf8');
  console.log(`enchaînement écrit : ${fichier}`);
}
