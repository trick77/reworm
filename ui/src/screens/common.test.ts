import { allYears } from "../lib/prefs";
import { FakeWorld } from "../test/fakeApi";
import { deckLabel } from "./common";

describe("deckLabel", () => {
  it("names sets, categories and genres in that order, an unknown one by its id", async () => {
    const decks = await new FakeWorld().device().decks();
    const [set, category, genre] = [
      decks.sets[0],
      decks.categories[0],
      decks.genres[0],
    ];
    const deck = allYears({
      genres: [genre.id],
      categories: [category.id, "gone"],
      sets: [set.id],
    });
    expect(deckLabel(deck, decks)).toBe(
      `${set.name} + ${category.name} + gone + ${genre.name}`,
    );
    // the decks are not loaded yet
    expect(deckLabel(deck)).toBe(
      `${set.id} + ${category.id} + gone + ${genre.id}`,
    );
  });

  it("says All songs for an empty deck, and the years when they are narrowed", () => {
    expect(deckLabel(allYears())).toBe("All songs");
    expect(deckLabel({ ...allYears(), from: 1960, to: 1989 })).toBe(
      "All songs · 1960–1989",
    );
  });
});
