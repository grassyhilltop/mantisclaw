# MantisClaw prebuilt files

This branch holds only binary files that `colab/mantisclaw_colab.ipynb` on the `main` branch downloads to start faster.
`t4/manifest.json` says what each file is, which GPU, driver and software versions it was made with, and its SHA-256.
They were made on a Colab T4 by `colab/make_prebuilt.sh` (main branch). Nothing here is needed to use MantisClaw: without
them the notebook builds the same things itself, which takes a few minutes longer.
