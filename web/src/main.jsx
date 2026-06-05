import React from "react";
import ReactDOM from "react-dom/client";
import {
  createBrowserRouter,
  RouterProvider,
  Navigate,
} from "react-router-dom";
import Broadcaster from "./components/Broadcaster.jsx";
import Listener from "./components/Listener.jsx";
import Recordings from "./components/Recordings.jsx";
import "./index.css";

const router = createBrowserRouter([
  { path: "/", element: <Navigate to="/listen" replace /> },
  { path: "/broadcast", element: <Broadcaster /> },
  { path: "/listen", element: <Listener /> },
  { path: "/recordings", element: <Recordings /> },
  { path: "*", element: <Navigate to="/listen" replace /> },
]);

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <RouterProvider router={router} />
  </React.StrictMode>
);
