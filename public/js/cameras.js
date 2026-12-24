// SPDX-License-Identifier: AGPL-3.0-or-later
// Vigie : calque « Caméras recensées » (éteint par défaut).
// Les caméras de surveillance cartographiées par des bénévoles sur OpenStreetMap, avec leur champ de
// vision estimé (modèle de Surveillance under Surveillance), dessinées par le téléphone. Il ne les
// demande qu'au serveur Vigie, par carrés d'environ 6 km préparés à l'avance (scripts/cameras.mjs) :
// jamais à Overpass ni à un autre service, qui apprendrait quelle zone la personne regarde.
// Vigie montre, chacun choisit : aucun chemin « hors champ » n'est jamais proposé.

import { tile2lat, tile2lng } from './vent.js';

// En dessous de ce zoom, un champ de 35 m ferait moins de 6 px : rien n'est dessiné ni demandé
export const CAM_MIN_ZOOM = 15;
// Portée maximale d'un champ (7 x 12 m) : une caméra du carré voisin peut déborder sur celui-ci
const MARGE_M = 90;
const M_PAR_DEG = 111_320;
const TOUR = 40_075_016.686; // circonférence de la Terre à l'équateur, en mètres

export function tuileDe(lat, lng, z) {
    const n = 2 ** z;
    const r = (lat * Math.PI) / 180;
    return [Math.floor(((lng + 180) / 360) * n), Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n)];
}

// Carrés de caméras (« x/y » au zoom zc) qui couvrent le cadre, élargi de la portée maximale
export function carresPour(sud, ouest, nord, est, zc) {
    const dLat = MARGE_M / M_PAR_DEG;
    const dLng = MARGE_M / (M_PAR_DEG * Math.cos((((sud + nord) / 2) * Math.PI) / 180));
    const [x0, y0] = tuileDe(nord + dLat, ouest - dLng, zc);
    const [x1, y1] = tuileDe(sud - dLat, est + dLng, zc);
    const out = [];
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) out.push(`${x}/${y}`);
    return out;
}

// Ce que renvoie le serveur, nettoyé : [lat, lng, portée] ou [lat, lng, portée, demi-angle, directions…]
export function lireCarre(liste) {
    if (!Array.isArray(liste)) return [];
    return liste.filter((c) => Array.isArray(c) && c.length >= 3 && c.length <= 40 && c.every(Number.isFinite));
}

// Dessine sur une tuile de carte (coin nord-ouest à `ox`, `oy` pixels du monde, monde de `W` pixels de
// large) : d'abord la zone filmée (tous les champs fondus en une seule teinte), puis chaque caméra.
function dessiner(ctx, cameras, ox, oy, W, taille, couleurs) {
    const px = (lng) => ((lng + 180) / 360) * W - ox;
    const py = (lat) => {
        const r = (lat * Math.PI) / 180;
        return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * W - oy;
    };
    const vus = [];
    ctx.beginPath();
    for (const c of cameras) {
        const x = px(c[1]);
        const y = py(c[0]);
        const r = (c[2] * W) / (TOUR * Math.cos((c[0] * Math.PI) / 180));
        if (x + r + 8 < 0 || y + r + 8 < 0 || x - r - 8 > taille || y - r - 8 > taille) continue;
        vus.push(x, y);
        if (r < 0.5) continue; // tournée vers le ciel : la caméra, sans champ
        if (c.length === 3) {
            ctx.moveTo(x + r, y);
            ctx.arc(x, y, r, 0, 2 * Math.PI);
            continue;
        }
        const demi = (c[3] * Math.PI) / 180;
        for (let i = 4; i < c.length; i++) {
            // 0° = nord pour la caméra, 0 = est pour le dessin
            const d = ((c[i] - 90) * Math.PI) / 180;
            ctx.moveTo(x, y);
            ctx.arc(x, y, r, d - demi, d + demi);
            ctx.closePath();
        }
    }
    ctx.fillStyle = couleurs.champ;
    ctx.globalAlpha = 0.24;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.beginPath();
    for (let i = 0; i < vus.length; i += 2) {
        ctx.moveTo(vus[i] + 3, vus[i + 1]);
        ctx.arc(vus[i], vus[i + 1], 3, 0, 2 * Math.PI);
    }
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = couleurs.bord;
    ctx.stroke();
    ctx.fillStyle = couleurs.point;
    ctx.fill();
}

// Le calque Leaflet : des tuiles dessinées sur le téléphone, rien qui capte le doigt (viser un danger
// reste possible au-dessus d'une caméra). charger(« x/y ») rend la liste d'un carré (promesse).
export function calqueCameras(L, { zoom, charger, couleurs, attribution }) {
    const Calque = L.GridLayer.extend({
        createTile(coords, done) {
            const t = this.getTileSize();
            const dpr = Math.min(2, window.devicePixelRatio || 1);
            const cv = document.createElement('canvas');
            cv.width = t.x * dpr;
            cv.height = t.y * dpr;
            const n = 2 ** coords.z;
            const sud = tile2lat(coords.y + 1, n);
            const nord = tile2lat(coords.y, n);
            const ouest = tile2lng(coords.x, n);
            const est = tile2lng(coords.x + 1, n);
            const dLat = MARGE_M / M_PAR_DEG;
            const dLng = MARGE_M / (M_PAR_DEG * Math.cos((((sud + nord) / 2) * Math.PI) / 180));
            Promise.allSettled(carresPour(sud, ouest, nord, est, zoom).map(charger)).then((res) => {
                const proches = [];
                for (const r of res) {
                    if (r.status !== 'fulfilled') continue;
                    for (const c of r.value) {
                        if (c[0] >= sud - dLat && c[0] <= nord + dLat && c[1] >= ouest - dLng && c[1] <= est + dLng) proches.push(c);
                    }
                }
                const ctx = cv.getContext('2d');
                ctx.scale(dpr, dpr);
                dessiner(ctx, proches, coords.x * t.x, coords.y * t.y, t.x * n, t.x, couleurs());
                done(null, cv);
            });
            return cv;
        },
    });
    return new Calque({
        pane: 'cameras',
        minZoom: CAM_MIN_ZOOM,
        maxZoom: 18,
        updateWhenIdle: true,
        updateWhenZooming: false,
        keepBuffer: 1,
        attribution,
    });
}
