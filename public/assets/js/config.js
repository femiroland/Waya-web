// Set per environment (Vercel: edit before deploy or inject at build). Never put secrets here.
window.WAYA_API = window.WAYA_API || (location.hostname === 'localhost' ? 'http://localhost:8080' : 'https://api.usewaya.com');
