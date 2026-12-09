#!/usr/bin/env node
/**
 * preparer.mjs — branche un dépôt sur la mise en ligne.
 *
 * Un dépôt, un jeton Cloudflare dédié, un enchaînement qui couvre tous les
 * Workers de ce dépôt. Le fichier écrit est autonome : aucun appel vers un
 * autre dépôt.
 *
 * Usage :
 *   node preparer.mjs --depot 6fried/educagames --projet educagames \
 *     --chemin D:/Work/MyProjects/educagames --plan plan-educagames.json [--sans-jeton]
 *
 * --sans-jeton : réécrit seulement l'enchaînement. Le jeton du projet existe
 * déjà et son secret est posé, on n'en refabrique pas un deuxième.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const args = {};
for (let i = 0; i < argv.length; i += 1) {
  const cle = argv[i];
  if (!cle.startsWith('--')) continue;
  const suivant = argv[i + 1];
  if (suivant === undefined || suivant.startsWith('--')) {
    args[cle.slice(2)] = true;      // drapeau nu
  } else {
    args[cle.slice(2)] = suivant;   // drapeau avec valeur
    i += 1;
  }
}

const depot = args.depot;
const projet = args.projet;
const compte = args.compte || 'd70d084d96430af75fb7c939f8b3eaaa';
const droits = (args.droits || 'Workers Scripts Write, Workers R2 Storage Write, D1 Write')
  .split(',').map((d) => d.trim()).filter(Boolean);
if (!depot || !projet) {
  console.error('il manque --depot owner/repo ou --projet nom');
  process.exit(1);
}

/**
 * L'enchaînement, une entrée de matrice par Worker du dépôt.
 *
 * `strict` (champ du plan, réglé projet par projet) : aucune voie de repli.
 * L'installation respecte le verrou ou échoue, les tests passent **avant** la
 * mise en ligne et l'arrêtent s'ils échouent. Sans ce champ, l'enchaînement
 * historique reste le même pour les projets qui ne l'ont pas demandé.
 */
function enchainement(plan, strict) {
  const entrees = plan.map((p) => [
    '          - worker: ' + p.worker,
    '            dossier: ' + p.dossier,
    '            construction: ' + JSON.stringify(p.construction),
    '            tests: ' + JSON.stringify(p.tests || ''),
  ].join('\n')).join('\n');

  const installer = strict
    ? [
      '      - name: Installer',
      '        working-directory: ${{ matrix.dossier }}',
      '        # Le verrou fait foi : un verrou desaccorde fait echouer la chaine.',
      '        run: npm ci --no-audit --no-fund',
    ]
    : [
      '      - name: Installer',
      '        working-directory: ${{ matrix.dossier }}',
      '        # npm ci d abord, parce qu il respecte le verrou ; s il refuse,',
      '        # on installe quand meme plutot que de bloquer une mise en ligne.',
      '        run: |',
      '          if [ -f package-lock.json ] && npm ci --no-audit --no-fund; then',
      '            exit 0',
      '          fi',
      '          echo "npm ci a echoue : repli sur npm install"',
      '          npm install --no-audit --no-fund --legacy-peer-deps',
    ];

  const construire = [
    '      - name: Construire',
    '        working-directory: ${{ matrix.dossier }}',
    '        run: ${{ matrix.construction }}',
  ];

  const tester = (bloquant) => [
    '      - name: Tester',
    "        if: matrix.tests != ''",
    '        working-directory: ${{ matrix.dossier }}',
    '        timeout-minutes: 8',
    ...(bloquant ? [] : ['        continue-on-error: true']),
    '        run: ${{ matrix.tests }}',
  ];

  const mettreEnLigne = [
    ...(strict ? [] : [
      '      # La mise en ligne passe AVANT les tests : une suite qui pend ne doit',
      '      # pas retarder la previsualisation. Les tests restent visibles, en',
      '      # suite et sans bloquer.',
    ]),
    '      - name: Mettre en ligne',
    '        uses: cloudflare/wrangler-action@v3',
    '        with:',
    '          apiToken: ${{ secrets.CLOUDFLARE_API_TOKEN }}',
    '          accountId: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}',
    '          workingDirectory: ${{ matrix.dossier }}',
    // L apercu passe par `--env preview` et non par `--name` : c est ce qui fait
    // pointer ses liaisons (API, base, bucket) vers les ressources d apercu au
    // lieu de celles de production. Un projet sans bloc `env.preview` deployerait
    // le meme nom que la production — a definir avant d ouvrir une branche preview.
    "          command: ${{ github.ref == 'refs/heads/main' && 'deploy' || 'deploy --env preview' }}",
  ];

  const etapes = strict
    ? [...installer, ...construire, ...tester(true), ...mettreEnLigne]
    : [...installer, ...construire, ...mettreEnLigne, ...tester(false)];

  return [
    '# Écrit par 6fried/pipeline — ne pas modifier ici.',
    '# Pour changer l enchaînement, corriger le script et le relancer.',
    'name: deploiement',
    '',
    'on:',
    '  push:',
    '    branches: [preview, main]',
    '  pull_request:',
    '    branches: [preview, main]',
    '',
    'jobs:',
    '  mise-en-ligne:',
    '    runs-on: ubuntu-latest',
    '    strategy:',
    '      fail-fast: false',
    '      matrix:',
    '        include:',
    entrees,
    '    env:',
    '      # wrangler ne doit jamais demander une connexion interactive.',
    '      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}',
    '      CLOUDFLARE_ACCOUNT_ID: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}',
    '      CI: true',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '      - uses: actions/setup-node@v4',
    '        with:',
    '          node-version: 24',
    ...etapes,
    '',
  ].join('\n');
}

/**
 * Le plan : soit la liste des Workers (forme historique), soit
 * `{ strict: true, workers: [...] }`.
 */
function lirePlan(chemin) {
  const brut = JSON.parse(readFileSync(chemin, 'utf8'));
  if (Array.isArray(brut)) return { strict: false, workers: brut };
  return { strict: brut.strict === true, workers: brut.workers };
}

function ecrireEnchainement() {
  const { strict, workers } = lirePlan(args.plan);
  const dest = join(args.chemin, '.github', 'workflows');
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, 'deploiement.yml'), enchainement(workers, strict), 'utf8');
  console.log('enchainement ecrit (' + workers.length + ' Workers' + (strict ? ', strict' : '') + ') : ' + join(dest, 'deploiement.yml'));
}

if (args['sans-jeton']) {
  ecrireEnchainement();
  console.log('aucun jeton touche');
  process.exit(0);
}

const maitre = readFileSync(join(homedir(), '.cloudflare', 'cloudflare.token'), 'utf8').trim();
const API = 'https://api.cloudflare.com/client/v4';

async function api(chemin, init = {}, jeton = maitre) {
  const r = await fetch(API + chemin, {
    ...init,
    headers: { Authorization: 'Bearer ' + jeton, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const corps = await r.json();
  if (!corps.success) {
    throw new Error((init.method || 'GET') + ' ' + chemin + ' : ' + (corps.errors || []).map((e) => e.message).join(', '));
  }
  return corps.result;
}

const groupes = await api('/accounts/' + compte + '/tokens/permission_groups?per_page=200');
const parNom = new Map(groupes.map((g) => [g.name, g.id]));
const inconnus = droits.filter((d) => !parNom.has(d));
if (inconnus.length) { console.error('droits introuvables :', inconnus.join(', ')); process.exit(1); }

const jeton = await api('/accounts/' + compte + '/tokens', {
  method: 'POST',
  body: JSON.stringify({
    name: 'ci-' + projet,
    policies: [{ effect: 'allow', resources: { ['com.cloudflare.api.account.' + compte]: '*' },
      permission_groups: droits.map((d) => ({ id: parNom.get(d) })) }],
  }),
});

const gh = { env: { ...process.env, GH_TOKEN: execFileSync('gh', ['auth', 'token', '-u', '6fried'], { encoding: 'utf8' }).trim() } };
execFileSync('gh', ['secret', 'set', 'CLOUDFLARE_API_TOKEN', '-R', depot, '--body', jeton.value], gh);
execFileSync('gh', ['variable', 'set', 'CLOUDFLARE_ACCOUNT_ID', '-R', depot, '--body', compte], gh);

const verif = await fetch(API + '/accounts/' + compte + '/workers/scripts', { headers: { Authorization: 'Bearer ' + jeton.value } });
if (!verif.ok) throw new Error('le jeton cree ne repond pas (' + verif.status + ')');
console.log('projet ' + projet + ' : jeton ' + jeton.id + ' cree et verifie');
console.log('depot ' + depot + ' : secret et variable poses');

if (args.chemin && args.plan) ecrireEnchainement();
