require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');
const multer = require('multer'); // NOUVEAU : pour l'upload de PDF

const app = express();
const PORT = process.env.PORT || 3000;

// Client Supabase avec la clé service_role
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Configuration de multer (garde le fichier en mémoire temporairement)
const upload = multer({ storage: multer.memoryStorage() });

// Middleware
app.use(cors());
app.use(express.json());

// Middleware d'authentification admin
function requireAdmin(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (token !== process.env.ADMIN_SECRET_TOKEN) {
    return res.status(401).json({ error: 'Accès non autorisé.' });
  }
  next();
}

// Vérification Admin OU Répétiteur (pour les routes partagées)
function requireStaff(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  const adminToken = process.env.ADMIN_SECRET_TOKEN;
  const repToken = process.env.REPETITEUR_SECRET_TOKEN;

  if (token !== adminToken && token !== repToken) {
    return res.status(401).json({ error: 'Accès non autorisé.' });
  }
  next();
}

// ============ ROUTES PUBLIQUES ============

// 1. Lister les tuteurs avec leurs matières
app.get('/api/tuteurs', async (req, res) => {
  const { data, error } = await supabase
    .from('tuteurs')
    .select(`id, nom_complet, niveau, tuteur_matieres ( matiere_id, matieres ( id, nom ) )`);
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// 2. Lister les matières
app.get('/api/matieres', async (req, res) => {
  const { data, error } = await supabase.from('matieres').select('*');
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// 3. Voir les séances (sans le lien Meet pour la sécurité)
app.get('/api/seances', async (req, res) => {
  const { data, error } = await supabase
    .from('seances')
    .select(`
      id, titre, description, date_seance, heure_debut, heure_fin, statut,
      matieres ( nom ),
      tuteurs ( nom_complet )
    `)
    .order('date_seance', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// 4. Rejoindre une séance (enregistre la présence et donne le lien Meet)
app.post('/api/seances/:id/rejoindre', async (req, res) => {
  const seanceId = req.params.id;
  const { prenom } = req.body;

  if (!prenom || prenom.trim() === '') {
    return res.status(400).json({ error: 'Le prénom est obligatoire.' });
  }

  const { data: seance, error: errSeance } = await supabase
    .from('seances')
    .select('lien_meet, statut')
    .eq('id', seanceId)
    .single();

  if (errSeance || !seance) return res.status(404).json({ error: 'Séance introuvable.' });
  if (seance.statut === 'annulee') return res.status(403).json({ error: 'Cette séance a été annulée.' });

  const { error: errPresence } = await supabase.from('presences').insert({
    seance_id: seanceId,
    etudiant_prenom: prenom.trim()
  });

  if (errPresence) return res.status(500).json({ error: errPresence.message });

  res.json({ lien_meet: seance.lien_meet });
});

// 5. Récupérer le lien du PDF de l'emploi du temps
app.get('/api/emploi-du-temps', async (req, res) => {
  const { data } = supabase.storage.from('emplois-du-temps').getPublicUrl('emploi_du_temps.pdf');
  res.json({ url: data.publicUrl });
});

// ============ ROUTES ADMIN (protégées) ============

// 6. Ajouter un tuteur
app.post('/api/admin/tuteurs', requireAdmin, async (req, res) => {
  const { nom_complet, niveau, matieres } = req.body;
  if (!nom_complet || !niveau || !matieres?.length) {
    return res.status(400).json({ error: 'Données incomplètes.' });
  }

  const { data: tuteur, error: errTuteur } = await supabase
    .from('tuteurs').insert({ nom_complet, niveau }).select().single();
  if (errTuteur) return res.status(500).json({ error: errTuteur.message });

  const liaisons = matieres.map(matiere_id => ({ tuteur_id: tuteur.id, matiere_id }));
  const { error: errLiaisons } = await supabase.from('tuteur_matieres').insert(liaisons);
  if (errLiaisons) return res.status(500).json({ error: errLiaisons.message });

  res.status(201).json(tuteur);
});

// 7. Supprimer un tuteur
app.delete('/api/admin/tuteurs/:id', requireAdmin, async (req, res) => {
  const { error } = await supabase.from('tuteurs').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ message: 'Tuteur supprimé.' });
});

// 8. Créer une séance
app.post('/api/admin/seances', requireAdmin, async (req, res) => {
  const { matiere_id, tuteur_id, titre, description, date_seance, heure_debut, heure_fin, lien_meet } = req.body;
  
  const { data, error } = await supabase.from('seances').insert({
    matiere_id, tuteur_id, titre, description, date_seance, heure_debut, heure_fin, lien_meet
  }).select().single();

  if (error) return res.status(500).json({ error: error.message });
  res.status(201).json(data);
});

// 9. Statistiques de présence pour les courbes
app.get('/api/admin/stats-presences', requireStaff, async (req, res) => {
  const { data, error } = await supabase
    .from('seances')
    .select(`
      id, titre, date_seance, statut,
      matieres ( nom ),
      presences ( id, etudiant_prenom )
    `)
    .order('date_seance', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// 10. Uploader l'emploi du temps PDF
app.post('/api/admin/emploi-du-temps', requireAdmin, upload.single('pdf'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Aucun fichier reçu.' });
    
    const { error } = await supabase.storage
      .from('emplois-du-temps')
      .upload('emploi_du_temps.pdf', req.file.buffer, {
        contentType: 'application/pdf',
        upsert: true
      });

    if (error) throw error;
    res.json({ message: 'Emploi du temps mis à jour !' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Démarrer le serveur
app.listen(PORT, () => {
  console.log(`✅ Backend démarré sur le port ${PORT}`);
});
