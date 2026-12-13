# Wake sleeping machines

If one of your T3 Code environments stays online, it can wake another linked machine. You can also send a text message to an existing thread while its machine sleeps. The online environment keeps the message until it can deliver it to the thread.

## Set up wake

1. On the machine you want to wake, enable Wake-on-LAN in its BIOS or UEFI and in the network adapter settings. Use a wired adapter if your hardware requires one. On Windows, turn off Fast Startup if you want to wake the machine after shutting it down and shutdown wake fails.
2. Keep the T3 Code desktop app or server running on the target machine so it can accept messages after it wakes. If it needs to wake from a full shutdown, arrange for T3 Code to start automatically.
3. In T3 Code, open **Settings → Environments → Linked environments** for the environment that stays online. Link it to the sleeping machine. Use a full-access link if you want it to deliver messages.
4. Open **Wake** on the link row. Choose **Magic packet**, select the target’s network adapter or enter its MAC address manually, and set a broadcast address or port if your network requires one. The defaults are `255.255.255.255` and UDP port `9`.
5. Save the settings and use **Send wake now** to test them. Use **Also wakes** if the same physical machine hosts multiple linked T3 Code environments.

Wake-on-LAN broadcasts normally stay on the local network. If the machine that stays online cannot send the packet on the target’s network, use **Run a command on this machine**. For example, enter `ssh` as the executable and add `router`, `etherwake`, and `02:00:00:12:34:56` as individual arguments. The command runs on the online environment with the exact argument list shown in Settings. Set up any required access so the command can run unattended.

## Send while a machine is asleep

Open an existing thread and send as usual. A connected environment with a configured full-access link wakes the machine and tries to deliver the message for up to 24 hours. The pending message shows the waker and offers **Wake again** if the target takes longer to respond. When delivered, it appears in the thread as your message.

If delivery fails or the message expires, it stays visible for seven days. Use **Restore to draft** to keep editing it or **Dismiss** to remove it from the queue.

A send with attachments waits on your device for the target to reconnect before uploading them. Starting a new thread also uses your device’s normal creation flow after requesting wake. You can request a wake without sending a message from the offline thread banner or the web command palette.
