(() => {
    try {
        const theme = new URLSearchParams(window.location.search).get('theme');
        if (theme === 'light' || theme === 'dark') {
            document.body.classList.toggle('light-theme', theme === 'light');
        }
    } catch {
        // Ignore URL parsing errors in non-browser harnesses.
    }
})();
