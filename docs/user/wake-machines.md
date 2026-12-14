# Wake sleeping machines

If one of your T3 Code environments stays online, it can wake another linked machine. You can also send a text message to an existing thread while its machine sleeps. The online environment keeps the message until it can deliver it to the thread.

## Set up wake

1. On the machine you want to wake, enable Wake-on-LAN in its BIOS or UEFI and in the network adapter settings. Use a wired adapter if your hardware requires one. On Windows, turn off Fast Startup if you want to wake the machine after shutting it down and shutdown wake fails.
2. Keep the T3 Code desktop app or server running on the target machine so it can accept messages after it wakes. If it needs to wake from a full shutdown, arrange for T3 Code to start automatically.
3. In T3 Code, open **Settings → Environments → Linked environments** for the environment that stays online. Link it to the sleeping machine. Use a full-access link if you want it to deliver messages.
4. Open **Wake settings** on the link row (or the gear on the machine's row in **Environments**). Under **How to wake it**, pick one:
   - **Wake-on-LAN** signals its network card. Pick one of the adapters T3 Code found on the machine while it was awake, or open **Advanced** to enter a MAC address, broadcast address or port. The defaults are `255.255.255.255` and UDP port `9`.
   - **Custom command** runs one line on the online machine, such as `ssh router etherwake 02:00:00:12:34:56`. It runs in `/bin/sh` on macOS and Linux and in PowerShell on Windows. Set up any access the command needs so it can run unattended.
5. Use **Test wake** or **Try it** to check it. The **Last try** line shows how it went; expand it to see the command's output. Turn on **Wakes together** for other linked environments on the same physical machine.

Wake-on-LAN broadcasts normally stay on the local network. If the online machine is not on the target's network, use a custom command that reaches it.

A link remembers the machine's port. On Windows with the WSL backend on, the desktop app always runs its Windows server on port `3773` and its WSL server on `3774` (or `T3CODE_PORT` and the port after it), so links keep working after a restart. If another program holds one of those ports, T3 Code says so instead of moving to another port.

## Send while a machine is asleep

A sleeping machine that can be woken shows a moon and **Asleep**. Picking it never wakes it; sending does. In an existing thread, the message shows **Pending**, and the machine shows **Waking…** on every device until it connects. A connected environment with a full-access link holds the message and delivers it once, for up to 24 hours.

The first message of a new thread stays in the composer while the machine wakes, and sends once it connects. Keep the app open until the thread opens; you can cancel or edit the message while it waits.

If the machine does not answer within 3 minutes, the message shows that it didn't wake up, with **Retry** and **Edit**. Edit puts the text back in the composer. A failed or expired message stays visible for seven days until you edit or dismiss it.

A send with attachments waits on your device for the machine to reconnect before uploading them.

## Move a thread to a sleeping machine

In **Continue on another machine**, a sleeping machine shows **Asleep**. Choose it and **Continue** to wake it. Its projects show up when it's ready, then pick one and move the thread. You can go back or close the dialog; the machine keeps waking.

## Keep machines awake

With **Keep awake while agents work** on, a machine stays awake while someone is about to use it or work is running on it, such as a turn, a terminal command, a setup script, a thread move or a message waiting to be delivered. It sleeps normally after that.
