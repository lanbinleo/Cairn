{
  description = "Cairn Tauri development environment for NixOS";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";

  outputs = { nixpkgs, ... }: {
    devShells = nixpkgs.lib.genAttrs [ "x86_64-linux" "aarch64-linux" ] (system:
      let pkgs = nixpkgs.legacyPackages.${system};
      in {
        default = pkgs.mkShell {
          packages = with pkgs; [
            cargo
            rustc
            nodejs_24
            pnpm_11
            pkg-config
            sqlite
            xdg-utils
          ];

          buildInputs = with pkgs; [
            gtk3
            webkitgtk_4_1
            libayatana-appindicator
            librsvg
          ];

          # The tray library is loaded with dlopen instead of linked by Cargo.
          shellHook = ''
            # GtkFileChooser constructs GSettings before it shows the native dialog.
            export XDG_DATA_DIRS="${pkgs.gtk3}/share/gsettings-schemas/${pkgs.gtk3.name}:${pkgs.gsettings-desktop-schemas}/share/gsettings-schemas/${pkgs.gsettings-desktop-schemas.name}:''${XDG_DATA_DIRS:-/usr/local/share:/usr/share}"
            export LD_LIBRARY_PATH="${pkgs.lib.makeLibraryPath [ pkgs.libayatana-appindicator ]}''${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
          '';
        };
      });
  };
}
