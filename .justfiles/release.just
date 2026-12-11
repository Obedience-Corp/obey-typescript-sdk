# Release checks. Nothing here publishes; see docs/releasing.md.

# Pack the committed tree in a disposable container, verify the files, run npm publish --dry-run, print the publish command.
[no-cd]
check:
    bash scripts/release-check.sh
