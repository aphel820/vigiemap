// SPDX-License-Identifier: AGPL-3.0-or-later
// Caméras recensées : préparation des carrés depuis un extrait .osm.pbf (fabriqué ici, sans réseau),
// modèle de champ de vision, et service des carrés par le serveur (jamais de cache, rien en mémoire).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync, deflateSync } from 'node:zlib';

let fails = 0;
const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'} : ${m}`); if (!c) fails++; };

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const dir = mkdtempSync(path.join(tmpdir(), 'vigie-cameras-'));
const SORTIE = path.join(dir, 'cameras');
// Avant tout import : config.js lit CAMERAS_DIR et le port une fois pour toutes
process.env.CAMERAS_DIR = SORTIE;
process.argv.push('--port=4506');
process.env.DEMO = '1';
process.env.CERT = 'nope';
process.env.KEY = 'nope';

const { champ, estCamera, encoder, tuile, ZOOM } = await import(new URL('../scripts/cameras.mjs', import.meta.url));
const { carresPour, lireCarre, tuileDe, CAM_MIN_ZOOM } = await import(new URL('../public/js/cameras.js', import.meta.url));
const { tile2lat, tile2lng } = await import(new URL('../public/js/vent.js', import.meta.url));

// ------------------------------------------------------------------ 1. modèle de champ de vision

const S = { man_made: 'surveillance' };
ok(estCamera(S) && estCamera({ ...S, 'surveillance:type': 'camera' }) && estCamera({ ...S, 'surveillance:type': 'ALPR' }), 'caméra, caméra ALPR et caméra sans type : gardées');
ok(!estCamera({ ...S, 'surveillance:type': 'guard' }), 'gardien : écarté');
ok(!estCamera({ ...S, surveillance: 'indoor' }), 'caméra d\'intérieur : écartée');
ok(!estCamera({ amenity: 'bench' }), 'autre objet : écarté');
ok(JSON.stringify(champ(S)) === '{"r":35}', 'sans rien : cercle de 35 m (5 m de haut)');
ok(champ({ ...S, height: '20' }).r === 84 && champ({ ...S, height: '2,5' }).r === 21, 'hauteur bornée entre 3 et 12 m (virgule comprise)');
const fixe = champ({ ...S, 'camera:type': 'fixed', 'camera:direction': '90' });
ok(Math.abs(fixe.r - 35 * Math.cos(Math.PI / 12)) < 1e-9 && fixe.demi === 30 && fixe.dirs[0] === 90, 'fixe et orientée : cône de 60°, inclinée de 15° par défaut');
ok(champ({ ...S, 'camera:type': 'fixed', 'camera:direction': 'NE', 'camera:angle': '90' }).r === 35 / 12, 'tournée vers le sol : petit cercle');
ok(champ({ ...S, 'camera:type': 'fixed', 'camera:direction': '0', 'camera:angle': '270' }).r === 0, 'tournée vers le ciel : aucun champ');
ok(champ({ ...S, 'camera:type': 'fixed', 'camera:direction': '0', 'camera:angle': '120' }).dirs[0] === 180, 'inclinée au-delà de la verticale : cône retourné');
ok(JSON.stringify(champ({ ...S, 'camera:type': 'dome', 'camera:direction': '180;0' })) === '{"r":35,"demi":90,"dirs":[180,0]}', 'dôme orienté : demi-cercles');
ok(JSON.stringify(champ({ ...S, 'camera:type': 'panning', direction: '45' })) === '{"r":35}', 'panoramique : cercle complet');
ok(champ({ ...S, 'camera:type': 'fixed', 'camera:direction': '-90' }).dirs[0] === 270, 'direction négative ramenée entre 0 et 360');
ok(JSON.stringify(encoder(48.8675049, 2.3636951, fixe)) === '[48.8675,2.3637,34,30,90]', 'encodage : au mètre près, portée arrondie');

// Téléphone et serveur rangent une caméra dans le même carré
const points = [[48.8675, 2.3637], [43.2965, 5.3698], [-20.88, 55.45], [14.6, -61.07], [51.09, 2.5], [41.4, 9.15]];
ok(points.every(([la, lo]) => tuile(la, lo).join('/') === tuileDe(la, lo, ZOOM).join('/')), 'même carré pour le serveur et le téléphone');
// Le carré de la place de la République, où sont rangées les caméras fabriquées plus bas
const [CX, CY] = tuile(48.867, 2.363);
const CLE = `${CX}/${CY}`;
const N = 2 ** ZOOM;
const [mLat, mLng] = [tile2lat(CY + 0.5, N), tile2lng(CX + 0.5, N)];
const autour = carresPour(mLat - 0.002, mLng - 0.002, mLat + 0.002, mLng + 0.002, ZOOM);
ok(autour.length === 1 && autour[0] === CLE, `cadre au milieu d'un carré : ce carré seul (${autour.join(', ')})`);
// À 15 m du bord est : la portée d'une caméra du carré voisin peut déborder, il est demandé aussi
const bordEst = tile2lng(CX + 1, N);
const auBord = carresPour(mLat - 0.002, bordEst - 0.0005, mLat + 0.002, bordEst - 0.0002, ZOOM);
ok(auBord.length === 2 && auBord.includes(CLE) && auBord.includes(`${CX + 1}/${CY}`), `cadre à 15 m du bord : le carré voisin aussi (${auBord.join(', ')})`);
ok(CAM_MIN_ZOOM === 15, 'rien de demandé ni de dessiné sous le zoom 15');
const lu = lireCarre([[48.8, 2.3, 35], [48.8, 2.3, 35, 30, 90], [48.8, 2.3], ['48', 2, 35], [48.8, 2.3, null], [48.8, 2.3, Infinity], 'x', null, Array(41).fill(1)]);
ok(lu.length === 2, `carré nettoyé sur le téléphone : seules les listes de nombres restent (${lu.length})`);
ok(lireCarre({ a: 1 }).length === 0 && lireCarre(null).length === 0, 'carré illisible : aucune caméra');

// ------------------------------------------------------------------ 2. extraits .osm.pbf fabriqués

const varint = (n) => {
    const out = [];
    do {
        let b = n % 128;
        n = Math.floor(n / 128);
        if (n > 0) b |= 0x80;
        out.push(b);
    } while (n > 0);
    return Buffer.from(out);
};
const zz = (n) => (n >= 0 ? 2 * n : -2 * n - 1);
const num = (f, n) => Buffer.concat([varint(f * 8), varint(n)]);
const lon = (f, b) => {
    const buf = Buffer.isBuffer(b) ? b : Buffer.from(b);
    return Buffer.concat([varint(f * 8 + 2), varint(buf.length), buf]);
};
const paquet = (nums, signe) => Buffer.concat(nums.map((n) => varint(signe ? zz(n) : n)));

function bloc({ denses = [], isoles = [], lignes = [], latOff = 0, lonOff = 0, gran = 100 }) {
    const table = [''];
    const ix = (s) => {
        let i = table.indexOf(s);
        if (i < 0) i = table.push(s) - 1;
        return i;
    };
    const coord = (deg, off) => Math.round((deg * 1e9 - off) / gran);
    const groupes = [];
    if (denses.length) {
        const ids = [];
        const lats = [];
        const lons = [];
        const kv = [];
        let p = [0, 0, 0];
        for (const n of denses) {
            const v = [n.id, coord(n.lat, latOff), coord(n.lng, lonOff)];
            ids.push(v[0] - p[0]);
            lats.push(v[1] - p[1]);
            lons.push(v[2] - p[2]);
            p = v;
            for (const [k, val] of Object.entries(n.tags || {})) kv.push(ix(k), ix(val));
            kv.push(0);
        }
        groupes.push(lon(2, Buffer.concat([lon(1, paquet(ids, true)), lon(8, paquet(lats, true)), lon(9, paquet(lons, true)), lon(10, paquet(kv, false))])));
    }
    const kv = (t) => [lon(2, paquet(Object.keys(t).map(ix), false)), lon(3, paquet(Object.values(t).map(ix), false))];
    for (const n of isoles) {
        groupes.push(lon(1, Buffer.concat([num(1, zz(n.id)), ...kv(n.tags), num(8, zz(coord(n.lat, latOff))), num(9, zz(coord(n.lng, lonOff)))])));
    }
    for (const w of lignes) groupes.push(lon(3, Buffer.concat([num(1, w.id), ...kv(w.tags), lon(8, paquet([1, 1, 1], true))])));
    return Buffer.concat([
        lon(1, Buffer.concat(table.map((s) => lon(1, s)))),
        ...groupes.map((g) => lon(2, g)),
        ...(gran !== 100 ? [num(17, gran)] : []),
        ...(latOff ? [num(19, latOff)] : []),
        ...(lonOff ? [num(20, lonOff)] : []),
    ]);
}
const entete = (date) => Buffer.concat([lon(4, 'OsmSchema-V0.6'), lon(4, 'DenseNodes'), num(32, Date.parse(date) / 1000)]);
function fichier(...blocs) {
    return Buffer.concat(blocs.map(([type, data, zlib]) => {
        const blob = zlib ? Buffer.concat([num(2, data.length), lon(3, deflateSync(data))]) : Buffer.concat([lon(1, data), num(2, data.length)]);
        const h = Buffer.concat([lon(1, type), num(3, blob.length)]);
        const n = Buffer.alloc(4);
        n.writeUInt32BE(h.length);
        return Buffer.concat([n, h, blob]);
    }));
}

// Place de la République, une caméra de chaque sorte
const P = (i) => [48.867 + i * 0.0001, 2.363 + i * 0.0001];
const cam = (id, i, tags = {}) => ({ id, lat: P(i)[0], lng: P(i)[1], tags: { man_made: 'surveillance', ...tags } });
const paris = [
    cam(1, 0),
    cam(2, 1, { 'surveillance:type': 'guard' }),
    cam(3, 2, { surveillance: 'indoor' }),
    cam(4, 3, { 'camera:type': 'fixed', 'camera:direction': '90' }),
    cam(5, 4, { 'camera:type': 'fixed', 'camera:direction': 'NE', 'camera:angle': '90' }),
    cam(6, 5, { 'camera:type': 'fixed', 'camera:direction': '0', 'camera:angle': '270' }),
    { id: 13, lat: 48.8, lng: 2.3 }, // point sans étiquette, au milieu des autres
    cam(7, 6, { 'camera:type': 'fixed', 'camera:direction': '0', 'camera:angle': '120' }),
    cam(8, 7, { 'camera:type': 'dome', 'camera:direction': '180;0' }),
    cam(9, 8, { height: '20', 'camera:type': 'panning', 'camera:direction': '45' }),
    cam(10, 9, { height: '2,5' }),
    cam(11, 10, { 'surveillance:type': 'ALPR' }),
    cam(12, 11, { 'surveillance:type': 'camera', direction: 'W;nimporte' }),
    cam(14, 12, { 'camera:type': 'fixed', 'camera:direction': '-90' }),
    cam(15, 0), // la caméra 1 saisie une deuxième fois dans OpenStreetMap : gardée une fois
    cam(16, 3, { 'camera:type': 'fixed', 'camera:direction': '270' }), // même mât que la 4, autre côté : gardée
    { ...cam(20, 0), lat: 52.52, lng: 13.4 }, // Berlin : hors des zones de Vigie
    { ...cam(21, 0), lat: 45.76, lng: 4.835 }, // Lyon
];
const A = path.join(dir, 'a.osm.pbf');
const B = path.join(dir, 'b.osm.pbf');
writeFileSync(A, fichier(
    ['OSMHeader', entete('2026-12-20T03:00:00Z'), true],
    ['OSMData', bloc({ denses: paris }), true],
    // Marseille en point isolé (rare dans les extraits, mais permis), et une caméra dessinée en ligne
    ['OSMData', bloc({ isoles: [{ ...cam(100, 0), lat: 43.2965, lng: 5.3698 }], lignes: [{ id: 30, tags: { man_made: 'surveillance' } }] }), false],
));
writeFileSync(B, fichier(
    ['OSMHeader', entete('2026-12-22T03:00:00Z'), true],
    // La même caméra que dans le premier extrait (bord commun de deux extraits) : comptée une fois
    ['OSMData', bloc({ denses: [cam(1, 0)] }), true],
    ['OSMData', bloc({ denses: [{ id: 50, lat: 48.9, lng: 2.4, tags: { amenity: 'bench' } }] }), true],
    // Martinique, coordonnées décalées et granularité différente (permis par le format)
    ['OSMData', bloc({ denses: [{ ...cam(40, 0), lat: 14.6, lng: -61.07 }], latOff: 14_000_000_000, gran: 1000 }), true],
));

const preparer = (...args) => spawnSync(process.execPath, ['--expose-gc', path.join(ROOT, 'scripts/cameras.mjs'), ...args], { encoding: 'utf8', timeout: 60_000 });
const r1 = preparer(`--pbf=${A}`, `--pbf=${B}`, `--sortie=${SORTIE}`);
ok(r1.status === 0, `préparation réussie${r1.status ? ` : ${r1.stderr}` : ''}`);
ok(/15 caméras dans 4 carrés/.test(r1.stdout), `15 caméras dans 4 carrés (${r1.stdout.split('\n')[0]})`);
ok(/Écartées : 2 \(gardiens, intérieur\), 1 hors des zones de Vigie, 1 dessinées en ligne/.test(r1.stdout), 'gardien et intérieur écartés, Berlin hors zone, la ligne comptée à part');
ok(/, 1 en double \(même point, même champ\)/.test(r1.stdout), 'la caméra saisie deux fois gardée une fois, celle du même mât tournée ailleurs gardée');
const meta = JSON.parse(readFileSync(path.join(SORTIE, 'meta.json'), 'utf8'));
ok(meta.zoom === 12 && meta.cameras === 15 && meta.carres === 4 && /^[a-f0-9]{8}$/.test(meta.version), `meta.json complet (${JSON.stringify(meta)})`);
ok(meta.date === '2026-12-20T03:00:00.000Z', 'date des données : la plus ancienne des sources');
const carre = (cle) => JSON.parse(brotliDecompressSync(readFileSync(path.join(SORTIE, '12', ...cle.split('/')) + '.json.br')).toString());
const attendu = [
    [48.867, 2.363, 35],
    [48.8673, 2.3633, 34, 30, 90],
    [48.8673, 2.3633, 34, 30, 270],
    [48.8674, 2.3634, 3],
    [48.8675, 2.3635, 0],
    [48.8676, 2.3636, 17, 30, 180], // 35 x |cos 120°|, un rien sous 17,5 en flottant
    [48.8677, 2.3637, 35, 90, 180, 0],
    [48.8678, 2.3638, 84],
    [48.8679, 2.3639, 21],
    [48.868, 2.364, 35],
    [48.8681, 2.3641, 35, 90, 270],
    [48.8682, 2.3642, 34, 30, 270],
];
const lp = carre(CLE);
ok(JSON.stringify(lp) === JSON.stringify(attendu), `carré de la République : les 12 caméras, triées, champ par champ (${JSON.stringify(lp)})`);
const mq = carre(tuile(14.6, -61.07).join('/'));
ok(mq.length === 1 && mq[0][0] === 14.6 && mq[0][1] === -61.07, `Martinique : décalage et granularité du bloc appliqués (${JSON.stringify(mq)})`);
ok(carre(tuile(43.2965, 5.3698).join('/'))[0][0] === 43.2965, 'Marseille : point isolé repris');
const travail = () => readdirSync(dir).filter((n) => n.startsWith('cameras.'));
ok(travail().length === 0, 'aucun dossier de travail laissé');

// Même données, même version (le téléphone garde son cache) ; données changées, nouvelle version
const r2 = preparer(`--pbf=${A}`, `--pbf=${B}`, `--sortie=${SORTIE}`);
ok(r2.status === 0 && JSON.parse(readFileSync(path.join(SORTIE, 'meta.json'), 'utf8')).version === meta.version, 'reconstruite à l\'identique : même version');
const r3 = preparer(`--pbf=${A}`, `--sortie=${path.join(dir, 'autre')}`);
ok(r3.status === 0 && JSON.parse(readFileSync(path.join(dir, 'autre', 'meta.json'), 'utf8')).version !== meta.version, 'données différentes : autre version');

// Extrait abîmé : rien ne change, les caméras en place restent servies
const coupe = path.join(dir, 'coupe.osm.pbf');
writeFileSync(coupe, readFileSync(A).subarray(0, readFileSync(A).length - 10));
const r4 = preparer(`--pbf=${coupe}`, `--sortie=${SORTIE}`);
ok(r4.status === 1 && /Caméras non préparées : extrait tronqué\. Celles déjà en place sont gardées\./.test(r4.stderr), `extrait tronqué : arrêt net (${r4.stderr.trim()})`);
const faux = path.join(dir, 'faux.osm.pbf');
writeFileSync(faux, 'ceci n\'est pas un extrait OpenStreetMap');
const r5 = preparer(`--pbf=${faux}`, `--sortie=${SORTIE}`);
ok(r5.status === 1 && /pas un extrait \.osm\.pbf/.test(r5.stderr), 'fichier qui n\'est pas un extrait : refusé');
const essai = (nom, contenu) => {
    const p = path.join(dir, nom);
    writeFileSync(p, contenu);
    return preparer(`--pbf=${p}`, `--sortie=${SORTIE}`);
};
const r9 = essai('vide.osm.pbf', '');
ok(r9.status === 1 && /aucun en-tête/.test(r9.stderr), 'fichier vide : refusé, rien de remplacé');
const r10 = essai('entete.osm.pbf', fichier(['OSMHeader', entete('2026-12-20T03:00:00Z'), true]));
ok(r10.status === 1 && /aucune caméra trouvée/.test(r10.stderr), 'extrait sans aucune caméra : refusé, rien de remplacé');
// Longueur annoncée plus grande que le bloc : arrêt net, sans lire au-delà
const menteur = Buffer.concat([lon(1, lon(1, 'surveillance')), varint(2 * 8 + 2), varint(1_000_000), Buffer.from('man_made')]);
const r11 = essai('menteur.osm.pbf', fichier(['OSMHeader', entete('2026-12-20T03:00:00Z'), true], ['OSMData', menteur, false]));
ok(r11.status === 1 && /bloc abîmé/.test(r11.stderr), `longueur mensongère dans un bloc : arrêt net (${r11.stderr.trim()})`);
// 40 Mio de zéros compressés en quelques Ko : la décompression s'arrête à 32 Mio
const bombe = Buffer.concat([lon(1, lon(1, 'surveillance')), lon(2, Buffer.alloc(40 * 1024 * 1024))]);
const r12 = essai('bombe.osm.pbf', fichier(['OSMHeader', entete('2026-12-20T03:00:00Z'), true], ['OSMData', bombe, true]));
ok(r12.status === 1 && /Caméras non préparées/.test(r12.stderr), `bloc qui gonfle au-delà de 32 Mio : arrêt avant d'épuiser la mémoire (${r12.stderr.trim().slice(0, 90)})`);
// Une erreur de chemin ne doit rien effacer : seul un dossier de caméras est remplacé
const autreDossier = path.join(dir, 'pas-des-cameras');
mkdirSync(autreDossier);
writeFileSync(path.join(autreDossier, 'garde.txt'), 'à garder');
const r13 = preparer(`--pbf=${A}`, `--sortie=${autreDossier}`);
ok(r13.status === 1 && /pas un dossier de caméras/.test(r13.stderr) && existsSync(path.join(autreDossier, 'garde.txt')), 'sortie qui n\'est pas un dossier de caméras : refusée, rien effacé');
// Une option mal écrite ne lance jamais le téléchargement de toute la France
const aide = preparer('--help');
ok(aide.status === 0 && /^Usage : npm run cameras/.test(aide.stdout), 'aide : affichée, rien de lancé');
const r6 = preparer(`--pbf ${A}`);
const r7 = preparer('--sortie', SORTIE);
const r8 = preparer(`--pbf=${A}`, '--zoom=13');
ok([r6, r7, r8].every((r) => r.status === 1 && /^Option inconnue/.test(r.stderr)), 'option inconnue ou mal écrite : refusée avant tout travail');
ok(JSON.parse(readFileSync(path.join(SORTIE, 'meta.json'), 'utf8')).version === meta.version && carre(CLE).length === 12 && travail().length === 0, 'après les échecs : les caméras en place, intactes, sans dossier de travail laissé');

// Deux préparations en même temps : chacune son dossier de travail, jamais un dossier à moitié en place
const lancer = () => new Promise((res) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'scripts/cameras.mjs'), `--pbf=${A}`, `--pbf=${B}`, `--sortie=${SORTIE}`], { stdio: 'ignore' });
    p.on('exit', (code) => res(code));
});
const codes = await Promise.all([lancer(), lancer(), lancer()]);
const fichiers = readdirSync(path.join(SORTIE, '12'), { recursive: true }).filter((n) => n.endsWith('.json.br'));
const metaApres = JSON.parse(readFileSync(path.join(SORTIE, 'meta.json'), 'utf8'));
ok(codes.includes(0) && metaApres.version === meta.version && fichiers.length === 4 && carre(CLE).length === 12, `trois préparations en même temps : un dossier complet en place (${codes.join(', ')}, ${fichiers.length} carrés)`);
ok(travail().length === 0, `trois préparations en même temps : aucun dossier de travail laissé (${travail().join(', ')})`);

// ------------------------------------------------------------------ 3. le serveur

await import(new URL('../server.js', import.meta.url));
await new Promise((res) => setTimeout(res, 300));
const get = (p, headers = {}, method = 'GET', port = 4506) => new Promise((res, rej) => {
    const q = http.request({ host: 'localhost', port, path: p, method, headers }, (x) => {
        const parts = [];
        x.on('data', (c) => parts.push(c));
        x.on('end', () => res({ status: x.statusCode, headers: x.headers, body: Buffer.concat(parts) }));
    });
    q.on('error', rej);
    q.end();
});

const conf = JSON.parse((await get('/api/config')).body);
ok(JSON.stringify(conf.cameras) === JSON.stringify({ zoom: 12, version: meta.version, date: '2026-12-20' }), `/api/config annonce les carrés (${JSON.stringify(conf.cameras)})`);
const br = await get(`/cameras/12/${CLE}.json`, { 'Accept-Encoding': 'gzip, deflate, br' });
ok(br.status === 200 && br.headers['content-encoding'] === 'br', 'carré servi compressé en brotli');
ok(JSON.stringify(JSON.parse(brotliDecompressSync(br.body))) === JSON.stringify(attendu), 'contenu identique au fichier préparé');
ok(br.headers['cache-control'] === 'no-store' && !('date' in br.headers), 'ni cache du navigateur, ni date (comme les tuiles)');
ok(/^application\/json/.test(br.headers['content-type']) && /Accept-Encoding/.test(br.headers.vary || ''), 'type JSON, varie selon la compression');
const brut = await get(`/cameras/12/${CLE}.json`);
ok(brut.status === 200 && !brut.headers['content-encoding'] && JSON.parse(brut.body).length === 12, 'navigateur sans brotli : JSON en clair');
ok(Number(brut.headers['content-length']) === brut.body.length, 'longueur annoncée exacte');
const vide = await get('/cameras/12/2000/1400.json');
ok(vide.status === 204 && vide.body.length === 0 && vide.headers['cache-control'] === 'no-store', 'carré sans caméra : 204, rien à lire');
ok((await get(`/cameras/13/${CX * 2}/${CY * 2}.json`)).status === 404, 'autre zoom : 404');
ok((await get(`/cameras/12/4096/${CY}.json`)).status === 404 && (await get(`/cameras/12/${CX}/4096.json`)).status === 404, 'carré hors du monde : 404');
ok((await get('/cameras/meta.json')).status === 404 && (await get(`/cameras/12/${CLE}.json.br`)).status === 404, 'fichiers du dossier jamais servis tels quels');
ok((await get(`/cameras/12/${CLE}.json`, { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors' })).status === 403, 'demandé par un autre site : refusé');
ok((await get(`/cameras/12/${CLE}.json`, {}, 'POST')).status === 405, 'POST : refusé');
// Carré illisible : erreur générique, et rien du carré demandé dans le journal du service
mkdirSync(path.join(SORTIE, '12', '2001', '1401.json.br'), { recursive: true });
const journal = [];
const erreur = console.error;
console.error = (...a) => journal.push(a.join(' '));
const illisible = await get('/cameras/12/2001/1401.json');
console.error = erreur;
ok(illisible.status === 500 && journal.length === 1 && !/2001|1401|cameras[\\/]/.test(journal.join(' ')), `carré illisible : 500, le journal ne dit pas lequel (« ${journal.join(' | ')} »)`);

// Rien gardé en mémoire : chaque carré est relu sur le disque
globalThis.gc?.();
const avant = process.memoryUsage().heapUsed;
for (let i = 0; i < 40; i++) {
    await Promise.all(Array.from({ length: 50 }, (_, j) => get(j % 2 ? `/cameras/12/${CLE}.json` : '/cameras/12/2000/1400.json', j % 3 ? { 'Accept-Encoding': 'br' } : {})));
}
globalThis.gc?.();
const pris = (process.memoryUsage().heapUsed - avant) / 1e6;
ok(pris < 3, `2 000 carrés servis : tas quasi inchangé (${pris.toFixed(2)} Mo)`);

// Serveur sans caméras préparées : rien d'annoncé, rien de servi
const sans = spawn(process.execPath, [path.join(ROOT, 'server.js'), '--port=4507'], {
    env: { ...process.env, CAMERAS_DIR: path.join(dir, 'absent') },
    stdio: 'ignore',
});
let confSans = null;
for (let i = 0; i < 50 && !confSans; i++) {
    await new Promise((res) => setTimeout(res, 100));
    confSans = await get('/api/config', {}, 'GET', 4507).then((x) => JSON.parse(x.body), () => null);
}
ok(confSans && confSans.cameras === null, `sans caméras préparées : /api/config les dit absentes (${JSON.stringify(confSans?.cameras)})`);
ok((await get(`/cameras/12/${CLE}.json`, {}, 'GET', 4507)).status === 404, 'sans caméras préparées : 404');
sans.kill();

rmSync(dir, { recursive: true, force: true });
console.log(fails ? `\n${fails} échec(s)` : '\nTout passe.');
process.exit(fails ? 1 : 0);
