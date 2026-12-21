from __future__ import annotations

from app.match import CatalogIndex
from app.sync import _tracearr_title

MOVIE_ROW = {
    "mediaType": "movie",
    "mediaTitle": "The Lord of the Rings: The Two Towers",
    "showTitle": None,
    "year": 2002,
}
EPISODE_ROW = {
    "mediaType": "episode",
    "mediaTitle": "Pilot",
    "showTitle": "Breaking Bad",
    "year": 2008,
}


def test_movie_rows_use_media_title():
    assert _tracearr_title(MOVIE_ROW, {}) == "The Lord of the Rings: The Two Towers"


def test_episode_rows_keep_the_show_title_over_the_episode_name():
    assert _tracearr_title(EPISODE_ROW, {}) == "Breaking Bad"


def test_plain_title_still_wins_over_media_title():
    assert _tracearr_title({"title": "Heat", "mediaTitle": "Other"}, {}) == "Heat"


def test_movie_row_with_only_media_title_matches_the_catalog():
    index = CatalogIndex()
    index.add(("movie", 121, 0), {"title": "The Lord of the Rings: The Two Towers", "year": 2002})
    title = _tracearr_title(MOVIE_ROW, {})
    assert index.resolve("movie", titles=[title], year=MOVIE_ROW["year"]) == ("movie", 121, 0)
