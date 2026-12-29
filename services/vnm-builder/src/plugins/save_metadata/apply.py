"""Install the temporary build.dump save-directory metadata hook."""

from save_metadata import prepare_save_metadata


def apply_overlay(ctx):
    ctx.apply_overlay_wrapper(prepare_save_metadata)
    return None
