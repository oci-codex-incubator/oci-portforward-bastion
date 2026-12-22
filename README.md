# Bastion Bridge

Bastion Bridge is a macOS and Windows app for OCI Bastion port forwarding. It keeps one SSH and one RDP connection ready to use. You can run both simultaneously and point them at different instances.

## Open the app

- **macOS:** Open `dist/Bastion Bridge.app` in Finder. The Apple silicon build requires macOS 13 or later and is ad hoc signed for local use.
- **Windows x64:** Extract `dist/Bastion-Bridge-win32-x64.zip` and run `Bastion Bridge.exe` from the extracted folder. Keep the rest of the folder alongside the unsigned executable. Install or enable the Windows **OpenSSH Client** optional feature. [Microsoft OpenSSH setup](https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh_install_firstuse)

Install the [OCI CLI](https://docs.oracle.com/en-us/iaas/Content/API/SDKDocs/cliinstall.htm) and make sure `oci --version` works. Reopen the app after changing your PATH.

### OCI credentials

- **CLI profile:** Configure a profile in `~/.oci/config` and select it under **OCI identity**. API key and CLI session token profiles are supported. The app also honors `OCI_CLI_CONFIG_FILE` and `OCI_CLI_AUTH` for profiles when inherited at launch. For a token profile, renew your CLI session when it expires.
- **Instance Principal:** On an OCI Compute instance, choose **Instance Principal** under **OCI identity**. The app discovers the region and tenancy from IMDSv2 and runs the CLI with `--auth instance_principal`. The instance must belong to a dynamic group with IAM policies to browse the relevant resources and create and delete Bastion sessions. Use `oci iam region list --auth instance_principal` to check CLI authentication from that machine. [OCI instance principal setup](https://docs.oracle.com/en-us/iaas/Content/Identity/Tasks/callingservicesfrominstances.htm)

## Start a tunnel

1. Select **SSH** or **RDP**. Choose the OCI identity, region, bastion compartment, and bastion.
2. Select the compute instance and its compartment. The app finds the private IPv4 address on the primary VNIC.
3. Set the VM and local ports. The defaults are VM port `22` and local port `2222` for SSH, or VM port `3389` and local port `13389` for RDP. Enter `0` as the local port to have macOS assign an available port.
4. For SSH, enter the VM's login name in **Connection → SSH user**. The default is `opc`. Bastion Bridge saves the username with the SSH configuration.
5. Select **Start tunnel**. Once connected, use the local address shown in the app.

### SSH

Select **Copy SSH command** and paste it into Terminal. The command includes the saved **SSH user** and the active local port. Your SSH client uses its usual configuration and identities. If it needs a specific VM key, add `-i /path/to/private-key` to that command.

Bastion Bridge generates a temporary key pair for each bastion session and uses it to authenticate to OCI Bastion. Your Terminal command connects through that tunnel and authenticates separately to the VM.

### RDP

To reuse an existing Windows App connection and its saved credentials, set **Local port** to `3389` (or the port in your saved connection). Start the tunnel and open your existing `localhost:3389` entry in Windows App. Keep **VM port** at `3389` if the Windows VM uses the default RDP port.

For a new connection, select **Copy address** and paste it into your RDP client, or choose **Open Remote Desktop** to open a temporary `.rdp` file in the associated client. The temporary file prompts for credentials. If the Windows machine running Bastion Bridge already uses local port `3389`, keep the default local port `13389` and use `127.0.0.1:13389` in your RDP client.

### Sessions and network access

The tunnel listens on `127.0.0.1`. Settings for both protocols are saved on this Mac as you edit them. The app requests up to three hours per session, subject to the bastion's limit, and shows the remaining time. After expiry, select **Start again** to create a fresh session.

On macOS, closing the window keeps its tunnels running. **Disconnect** closes the selected tunnel and requests deletion of its OCI session. Quitting does the same for both tunnels. On Windows, closing the window quits the app.

If the app shows **Connected** but Windows App times out, check the path from the bastion's private endpoint to the VM. The bastion subnet needs an outbound rule to the **VM's private IP** on TCP `3389`. The VM's network security group or subnet security list needs an inbound rule from the **bastion's private endpoint IP** on TCP `3389`. Verify that Remote Desktop is enabled and permitted by Windows Firewall. The Windows VM only needs the RDP service. OCI also requires the public egress IP of the machine running Bastion Bridge to be in the bastion's client CIDR allowlist. [Oracle Bastion networking guidance](https://www.ateam-oracle.com/oci-bastion-as-a-service)

## Develop or rebuild

```sh
npm install
npm start
```

Run `npm run package:mac` on macOS or `npm run package:win` on Windows. To build the Windows ZIP from macOS, set `ELECTRON_ZIP` to the matching official Electron Windows x64 archive before running `npm run package:win`. An ARM64 Windows build requires the ARM64 runtime and `BASTION_WINDOWS_ARCH=arm64` when cross-packaging. Git ignores generated builds in `dist/` and dependencies in `node_modules/`.
