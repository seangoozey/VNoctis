"""Apply the modern lane base shell template and owned presplash asset to staged output."""

from __future__ import annotations

import html
import json
import re
from pathlib import Path

PLUGIN_DIR = Path(__file__).resolve().parent
TITLE_TOKEN = "__VNM_GAME_TITLE__"
CONFIG_TOKEN = "__VNM_SHELL_CONFIG_JSON__"

_TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.IGNORECASE | re.DOTALL)


def _extract_staged_title(output_dir: Path) -> str:
    """Read the display title `web.rpy` already computed into staged index.html."""
    staged = output_dir / "index.html"
    try:
        text = staged.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return "Ren'Py Web Game"
    match = _TITLE_RE.search(text)
    if not match:
        return "Ren'Py Web Game"
    cleaned = re.sub(r"<[^>]+>", "", html.unescape(match.group(1))).strip()
    return cleaned or "Ren'Py Web Game"


def render_modern_shell(template_text: str, *, title: str, config: dict) -> str:
    if template_text.count(TITLE_TOKEN) != 1 or template_text.count(CONFIG_TOKEN) != 1:
        raise RuntimeError("modern_shell template must contain exactly one title and config token")
    config_json = json.dumps(config, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
    rendered = template_text.replace(TITLE_TOKEN, html.escape(title, quote=True))
    return rendered.replace(CONFIG_TOKEN, config_json)


def apply_shell(ctx):
    template_text = (PLUGIN_DIR / "index_template.html").read_text(encoding="utf-8")
    output_dir = Path(ctx.output_dir)
    title = _extract_staged_title(output_dir)
    offline_supported = ctx.game_facts.get("offlineSupported", ctx.lane != "py2-pyapp")
    config = {
        "lane": ctx.lane,
        "shellFamily": "modern",
        "hostSdk": ctx.host_version,
        "gameId": ctx.game_facts.get("gameId"),
        "offlineSupported": bool(offline_supported),
    }
    rendered = render_modern_shell(template_text, title=title, config=config)
    ctx.write_shell_file("index.html", rendered)
    ctx.write_shell_bytes("web-presplash.webp", (PLUGIN_DIR / "web-presplash.webp").read_bytes())
    return None
