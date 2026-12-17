// Set per environment. Never put secrets here.
window.ADMIN_API = window.ADMIN_API || (location.hostname === 'localhost' ? 'http://localhost:8080' : 'https://api.usewaya.com');
