/**
 * Synchro des guides du Cockpit Business.
 *
 * Remplace la partie « quel guide pour quel post » de l'ancien cron Supabase
 * (ig-autoreply-15min). Pour chaque post récent du compte SYNCHRO_COMPTE :
 *   1. le mot-clé est lu dans la légende (« Commente « MOT » … ») ;
 *   2. le guide est la page GUIDES_BASE_URL/<mot>, son titre vient de og:title ;
 *   3. une campagne liée à ce post est créée, une seule fois.
 * Une campagne qui existe déjà pour le post n'est jamais modifiée : on peut donc
 * l'éditer ou la mettre en pause dans l'interface. Un guide pas encore en ligne
 * (404) est retenté au passage suivant.
 */
import { prisma } from "@/lib/db/client";
import {
  createInstagramContext,
  getRecentMediaComments,
  getUserMedia,
  type InstagramComment,
} from "@/lib/instagram/provider";
import { generateReportShareSlug } from "@/lib/reports/share";
import { foldDiacritics, matchKeywords } from "@/lib/utils/keyword-matcher";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_POST_AGE_MS = 8 * DAY_MS;

// Mots-clés dont la page ne porte pas le même nom.
const ALIAS: Record<string, { slug: string; article: string }> = {
  ebook: { slug: "bras-droit-ia", article: "l'ebook" },
};

export const REPONSES_PUBLIQUES = [
  "Mp envoyé ! 📩",
  "C'est parti dans tes DM 🚀",
  "Je viens de t'envoyer le guide en privé 👌",
  "Envoyé ! Regarde tes messages 📬",
  "Hop, c'est dans ta messagerie ✉️",
  "Je t'ai écrit en DM 🙌",
  "Guide envoyé en MP, bonne lecture !",
  "Check tes DM 😉",
  "C'est envoyé, dis-moi ce que tu en penses !",
  "Fait ! Tu l'as en message privé 📩",
];

/** « Commente « MOT » », "MOT" ou “MOT” dans la légende. */
export function motCleDeLegende(caption: string): string | null {
  const m = caption.match(/comment\w*\s*[«"“”]\s*([^»"“”]+?)\s*[»"“”]/i);
  const mot = m?.[1]?.trim();
  return mot && mot.length <= 50 ? mot : null;
}

export function pageDuGuide(motCle: string): { slug: string; article: string } {
  const slug = foldDiacritics(motCle).toLowerCase().replace(/[^a-z0-9]/g, "");
  return ALIAS[slug] ?? { slug, article: "le guide" };
}

export function titreDepuisHtml(html: string): string | null {
  const brut = html.match(
    /<meta\s+property=["']og:title["']\s+content=(?:"([^"]*)"|'([^']*)')/i
  );
  const titre = (brut?.[1] ?? brut?.[2])
    ?.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .split(" · Guide gratuit")[0]
    .trim();
  return titre || null;
}

export function messageDm(libelle: string, url: string): string {
  return `Hello ! Merci pour ton commentaire 🙏\n\nVoici ${libelle} :\n👉 ${url}\n\nTu laisses ton mail et il arrive direct dans ta boîte.`;
}

/**
 * Commentaires à ne pas servir au démarrage : ceux de personnes à qui le compte
 * a déjà répondu sous ce post (l'ancien cron leur a envoyé le guide), quand un
 * autre de leurs commentaires contient aussi le mot-clé.
 */
export function dejaServis(
  comments: InstagramComment[],
  ownerId: string,
  motCle: string
): InstagramComment[] {
  const repondu = (c: InstagramComment) =>
    (c.replies?.data ?? []).some((r) => r.from?.id === ownerId);
  const personnes = new Set(
    comments.filter(repondu).map((c) => c.from?.id).filter(Boolean)
  );
  return comments.filter(
    (c) =>
      c.from?.id !== undefined &&
      personnes.has(c.from.id) &&
      !repondu(c) &&
      matchKeywords(c.text ?? "", [motCle], false).matched
  );
}

async function lireGuide(baseUrl: string, motCle: string) {
  const { slug, article } = pageDuGuide(motCle);
  if (!slug) return null;
  const url = `${baseUrl.replace(/\/$/, "")}/${slug}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${url} répond ${res.status}`);
  const titre = titreDepuisHtml(await res.text());
  return titre ? { url, libelle: `${article} « ${titre} »` } : null;
}

export async function synchroniserGuides(): Promise<{ creees: number }> {
  const baseUrl = process.env.GUIDES_BASE_URL;
  const compte = process.env.SYNCHRO_COMPTE;
  if (!baseUrl || !compte) return { creees: 0 };

  const account = await prisma.instagramAccount.findFirst({
    where: { username: compte },
  });
  if (!account) return { creees: 0 };

  const context = await createInstagramContext(account);
  const medias = await getUserMedia({ context, limit: 10 });
  const existantes = await prisma.automation.findMany({
    where: { instagramAccountId: account.id, postId: { in: medias.map((m) => m.id) } },
    select: { postId: true },
  });
  const vus = new Set(existantes.map((a) => a.postId));
  let creees = 0;

  for (const m of medias) {
    if (vus.has(m.id)) continue;
    if (m.timestamp && Date.now() - Date.parse(m.timestamp) > MAX_POST_AGE_MS) continue;
    const motCle = motCleDeLegende(m.caption ?? "");
    if (!motCle) continue;
    try {
      const guide = await lireGuide(baseUrl, motCle);
      if (!guide) {
        console.log(`[Synchro] Pas encore de page pour « ${motCle} » (${m.permalink ?? m.id})`);
        continue;
      }
      const comments = await getRecentMediaComments({
        context,
        mediaId: m.id,
        sinceMs: Date.now() - MAX_POST_AGE_MS,
      });
      const servis = dejaServis(comments, account.instagramId, motCle);
      const maintenant = new Date();
      // Campagne et historique dans la même écriture : la campagne n'est jamais
      // active sans la liste des personnes déjà servies.
      await prisma.automation.create({
        data: {
          name: `${motCle} · guide auto`,
          postId: m.id,
          postUrl: m.permalink ?? null,
          keywords: [motCle],
          wholeWordMatch: false,
          dmMessage: messageDm(guide.libelle, guide.url),
          publicReplyEnabled: true,
          publicReplyMessages: REPONSES_PUBLIQUES,
          publicReplyMessage: REPONSES_PUBLIQUES[0],
          isActive: true,
          workspaceId: account.workspaceId,
          instagramAccountId: account.id,
          reportShareSlug: generateReportShareSlug(),
          dmLogs: {
            create: servis.map((c) => ({
              workspaceId: account.workspaceId,
              instagramAccountId: account.id,
              commenterId: c.from!.id,
              commenterName: c.from?.username,
              commentText: c.text ?? "",
              commentId: c.id,
              matchedKeyword: motCle,
              status: "SENT" as const,
              publicReplySentAt: maintenant,
              errorMessage: "Déjà servi par l'ancien système",
            })),
          },
        },
      });
      creees += 1;
      console.log(`[Synchro] Campagne créée : « ${motCle} » → ${guide.url} (${servis.length} déjà servis)`);
    } catch (error) {
      console.error(
        `[Synchro] « ${motCle} » :`,
        error instanceof Error ? error.message : error
      );
    }
  }
  return { creees };
}
