"""Write immutable offline asset inventory after other shell hooks finish."""

from offline_manifest import write_offline_manifest


def apply_shell(ctx):
    ctx.apply_shell_wrapper(write_offline_manifest, ctx.output_dir)
    return None
