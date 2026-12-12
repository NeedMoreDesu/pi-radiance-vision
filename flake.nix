{
  description = "Pi extension: video, GIFs, stills, PDFs, and text understood via a local Radiance engine — vision_file_enquire (text answers), vision_file_slides (key frames as image blocks), vision_file_full_ingest (context-resident media)";

  # No real outputs: consumers (e.g. nixos_config) pull the source tree
  # itself as a flake input and link extensions/vision-reader.ts from it.
  # `outputs` must exist for the flake schema; empty is fine.
  outputs = { self }: { };
}