import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

const db = vi.hoisted(() => ({
  instagramAccount: { findFirst: vi.fn() },
  automation: { findMany: vi.fn(), create: vi.fn() },
}));
const ig = vi.hoisted(() => ({
  createInstagramContext: vi.fn(async () => ({ provider: "META" })),
  getUserMedia: vi.fn(),
  getRecentMediaComments: vi.fn(),
}));
vi.mock("@/lib/db/client", () => ({ prisma: db }));
vi.mock("@/lib/instagram/provider", () => ig);

import {
  dejaServis, motCleDeLegende, pageDuGuide, synchroniserGuides, titreDepuisHtml,
} from "@/lib/automation/synchro-guides";

const html = `<meta property="og:title" content="Fais avouer ChatGPT : le prompt de l&#39;interrogatoire · Guide gratuit · Le Cockpit Business">`;

describe("lecture de la légende et du guide", () => {
  it("lit le mot-clé quels que soient les guillemets", () => {
    expect(motCleDeLegende("Commente « INNOCENT » et je t'envoie")).toBe("INNOCENT");
    expect(motCleDeLegende('Commente "GTA" !')).toBe("GTA");
    expect(motCleDeLegende("Commente “Ebook”")).toBe("Ebook");
    expect(motCleDeLegende("Aucun mot ici")).toBeNull();
  });
  it("trouve la page, y compris l'alias Ebook", () => {
    expect(pageDuGuide("INNOCENT").slug).toBe("innocent");
    expect(pageDuGuide("Ebook")).toEqual({ slug: "bras-droit-ia", article: "l'ebook" });
  });
  it("nettoie le titre", () => {
    expect(titreDepuisHtml(html)).toBe("Fais avouer ChatGPT : le prompt de l'interrogatoire");
  });
});

describe("déjà servis", () => {
  it("retient le 2e commentaire d'une personne déjà servie, pas un nouveau venu", () => {
    const c = (id: string, qui: string, text: string, servi = false) => ({
      id, text, timestamp: "", from: { id: qui },
      replies: { data: servi ? [{ id: "r", from: { id: "moi" } }] : [] },
    });
    const liste = [c("1", "a", "GTA", true), c("2", "a", "gta svp"), c("3", "b", "GTA"), c("4", "a", "merci")];
    expect(dejaServis(liste as never, "moi", "GTA").map((x) => x.id)).toEqual(["2"]);
  });
});

describe("synchroniserGuides", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.GUIDES_BASE_URL = "https://guides.test";
    process.env.SYNCHRO_COMPTE = "noe";
    db.instagramAccount.findFirst.mockResolvedValue({ id: "acc", instagramId: "moi", workspaceId: "w" });
    ig.getRecentMediaComments.mockResolvedValue([]);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("crée une campagne par nouveau post et ignore les autres", async () => {
    const now = new Date().toISOString();
    ig.getUserMedia.mockResolvedValue([
      { id: "p1", caption: "Commente « INNOCENT »", timestamp: now },
      { id: "p2", caption: "Commente « GTA »", timestamp: now },
      { id: "p3", caption: "Commente « FUTUR »", timestamp: now },
      { id: "p4", caption: "Commente « VIEUX »", timestamp: "2020-01-01T00:00:00Z" },
    ]);
    db.automation.findMany.mockResolvedValue([{ postId: "p2" }]);
    vi.stubGlobal("fetch", vi.fn(async (u: string) =>
      u.endsWith("/futur") ? new Response("", { status: 404 }) : new Response(html)));
    expect(await synchroniserGuides()).toEqual({ creees: 1 });
    const data = db.automation.create.mock.calls[0][0].data;
    expect(data.postId).toBe("p1");
    expect(data.dmMessage).toContain("https://guides.test/innocent");
    expect(data.publicReplyMessages).toHaveLength(10);
  });

  it("ne fait rien sans compte configuré", async () => {
    delete process.env.SYNCHRO_COMPTE;
    expect(await synchroniserGuides()).toEqual({ creees: 0 });
  });
});
